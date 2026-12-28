// Package relay carries the few messages with which a page and a node find each other before they have a
// connection of their own (join --keep, --remote and --kubectl). It is the part of an ntfy server
// (https://ntfy.sh) that they use, so the page takes either:
//
//	POST /<topic>              sends the body
//	GET /<topic>/sse           the messages, as server-sent events
//	GET /<topic>/json?since=   the messages, a line of JSON for each; since=30s: also those of the last 30 seconds
//
// The messages are sealed with a key that this server does not have, and nobody can guess a topic. It keeps
// them in memory for as long as since can ask.
package relay

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"regexp"
	"slices"
	"sync"
	"time"
	"unicode/utf8"
)

const (
	keep       = time.Minute // a message
	maxMessage = 4096        // bytes, as ntfy.sh
	// what the server keeps in memory at most: 4 MiB of messages
	maxMessages    = 1024
	maxSubscribers = 4096
	// messages that wait for a subscriber who does not read
	maxWaiting = 16
	// so that a proxy in between does not end a quiet connection
	keepAlive = 30 * time.Second
)

// The topics of tabernetes only: this is no message service for others.
var route = regexp.MustCompile(`^/(tabernetes-[A-Za-z0-9_-]{16,64})(?:/(sse|json))?$`)

type message struct {
	Time    int64  `json:"time"`
	Event   string `json:"event"`
	Topic   string `json:"topic"`
	Message string `json:"message,omitempty"`
	at      time.Time
}

// Relay is the handler of the paths above.
type Relay struct {
	mu          sync.Mutex
	messages    []message // the oldest first
	subscribers map[chan message]string
}

// New returns a relay without messages.
func New() *Relay { return &Relay{subscribers: map[chan message]string{}} }

func newMessage(event, topic, text string) message {
	now := time.Now()
	return message{Time: now.Unix(), Event: event, Topic: topic, Message: text, at: now}
}

func (s *Relay) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	m := route.FindStringSubmatch(r.URL.Path)
	if m == nil {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	switch {
	case m[2] == "" && r.Method == http.MethodPost:
		s.publish(w, r, m[1])
	case m[2] != "" && r.Method == http.MethodGet:
		s.subscribe(w, r, m[1], m[2] == "sse")
	default:
		http.Error(w, "POST to a topic, or GET its /sse or /json", http.StatusMethodNotAllowed)
	}
}

func (s *Relay) publish(w http.ResponseWriter, r *http.Request, topic string) {
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxMessage))
	if tooLarge := (*http.MaxBytesError)(nil); errors.As(err, &tooLarge) {
		http.Error(w, "the message is too long", http.StatusRequestEntityTooLarge)
		return
	}
	if err != nil || len(body) == 0 || !utf8.Valid(body) {
		http.Error(w, "no message", http.StatusBadRequest)
		return
	}
	m := newMessage("message", topic, string(body))
	s.mu.Lock()
	s.expire()
	if len(s.messages) == maxMessages {
		s.messages = slices.Delete(s.messages, 0, 1)
	}
	s.messages = append(s.messages, m)
	for c, of := range s.subscribers {
		if of == topic {
			select {
			case c <- m:
			default: // does not read
			}
		}
	}
	s.mu.Unlock()
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(m)
}

// expire deletes the old messages. The caller has the lock.
func (s *Relay) expire() {
	s.messages = slices.DeleteFunc(s.messages, func(m message) bool { return time.Since(m.at) > keep })
}

func (s *Relay) subscribe(w http.ResponseWriter, r *http.Request, topic string, sse bool) {
	var since time.Duration
	if q := r.URL.Query().Get("since"); q != "" {
		var err error
		if since, err = time.ParseDuration(q); err != nil {
			http.Error(w, "since is a duration here, such as 30s", http.StatusBadRequest)
			return
		}
	}
	c := make(chan message, maxWaiting)
	s.mu.Lock()
	if len(s.subscribers) >= maxSubscribers {
		s.mu.Unlock()
		http.Error(w, "too many subscribers", http.StatusServiceUnavailable)
		return
	}
	s.expire()
	first := []message{newMessage("open", topic, "")}
	for _, m := range s.messages {
		if m.Topic == topic && time.Since(m.at) <= since {
			first = append(first, m)
		}
	}
	s.subscribers[c] = topic
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		delete(s.subscribers, c)
		s.mu.Unlock()
	}()

	w.Header().Set("Content-Type", "application/x-ndjson; charset=utf-8")
	if sse {
		w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
	}
	w.Header().Set("X-Accel-Buffering", "no") // nginx would wait for more
	out := http.NewResponseController(w)
	send := func(m message) error {
		b, err := json.Marshal(m)
		if err != nil {
			return err
		}
		if sse {
			event := ""
			if m.Event != "message" { // the page listens to those without a name
				event = "event: " + m.Event + "\n"
			}
			b = []byte(event + "data: " + string(b) + "\n")
		}
		_ = out.SetWriteDeadline(time.Now().Add(keepAlive))
		if _, err := w.Write(append(b, '\n')); err != nil {
			return err
		}
		return out.Flush()
	}
	for _, m := range first {
		if send(m) != nil {
			return
		}
	}
	t := time.NewTicker(keepAlive)
	defer t.Stop()
	for {
		m := message{}
		select {
		case <-r.Context().Done():
			return
		case m = <-c:
		case <-t.C:
			m = newMessage("keepalive", topic, "")
		}
		if send(m) != nil {
			return
		}
	}
}
