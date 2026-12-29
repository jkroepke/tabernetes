package main

import (
	"bufio"
	"context"
	"encoding/binary"
	"encoding/json"
	"io"
	"log"
	"net/http"
	"net/url"
	"sync"
	"time"

	"github.com/jkroepke/tabernetes/backend/gateway"
)

// The images of the pods in the browsers. No large registry lets a page read its answers, so a page needs a
// mirror. This node is one, for the registries that the page has none for (the option nodeMirror of createCluster): the
// page sends a request over a data channel "mirror", and backend/mirror/ gets the answer. The rules of the
// gateway say what is out of reach.
//
// A channel carries one request (vm/api/overport.ts):
//
//	page: {"url", "headers"} as JSON, then the number of bytes that it has read, each as a uint32
//	node: mirrorHead with {"status", "headers"}, mirrorData with bytes, mirrorEnd
//
// A channel that closes without mirrorEnd broke off.
const (
	mirrorHead = 1
	mirrorData = 2
	mirrorEnd  = 3

	// mirrorWindow is how many bytes the page may have to read.
	mirrorWindow = 4 << 20
	// mirrorChunk is how many go in a message: a data channel takes less than 64 KiB.
	mirrorChunk = 60 << 10
	// mirrorIdle ends a channel on which nothing moves: a worker that ends in the middle of a pull does not close it.
	mirrorIdle = 2 * time.Minute
)

// serveMirror answers one request of a page, and returns when the page closes the channel.
func (m *mesh) serveMirror(raw io.ReadWriteCloser) {
	defer raw.Close()
	stop := context.AfterFunc(m.ctx, func() { raw.Close() })
	defer stop()
	ctx, cancel := context.WithCancel(m.ctx)
	defer cancel()

	idle := time.AfterFunc(mirrorIdle, func() { raw.Close() })
	defer idle.Stop()
	buf := make([]byte, gateway.MaxMessage)
	n, err := raw.Read(buf)
	if err != nil {
		return
	}
	var req struct {
		URL     string            `json:"url"`
		Headers map[string]string `json:"headers"`
	}
	if err := json.Unmarshal(buf[:n], &req); err != nil {
		log.Printf("mirror: %v", err)
		return
	}
	u, err := url.Parse(req.URL)
	if err != nil {
		log.Printf("mirror: %v", err)
		return
	}
	r, err := http.NewRequestWithContext(ctx, http.MethodGet, "/", nil)
	if err != nil {
		return
	}
	r.URL = &url.URL{Path: "/" + u.Host + u.Path, RawQuery: u.RawQuery}
	for k, v := range req.Headers {
		r.Header.Set(k, v)
	}

	w := newChannelWriter(raw)
	go func() {
		defer func() {
			if e := recover(); e != nil {
				if e != http.ErrAbortHandler { // the registry broke off
					log.Printf("mirror: %v", e)
				}
				raw.Close()
			}
		}()
		m.mirror.ServeHTTP(w, r)
		if ctx.Err() == nil { // else it may have only a part
			w.end()
		}
	}()
	// What it has read, until it closes the channel: it does that when it has all, or wants no more.
	for {
		n, err := raw.Read(buf)
		if err != nil {
			w.close()
			return
		}
		idle.Reset(mirrorIdle)
		if n == 4 {
			w.read(int(binary.BigEndian.Uint32(buf)))
		}
	}
}

// channelWriter is the http.ResponseWriter of a request on a data channel.
type channelWriter struct {
	raw    io.WriteCloser
	header http.Header
	wrote  bool
	body   *bufio.Writer // the registry sends small pieces
	msg    []byte        // of data

	mu     sync.Mutex
	change *sync.Cond // something below changed
	credit int        // bytes that the page takes
	closed bool
}

func newChannelWriter(raw io.WriteCloser) *channelWriter {
	w := &channelWriter{raw: raw, header: http.Header{}, credit: mirrorWindow}
	w.change = sync.NewCond(&w.mu)
	w.body = bufio.NewWriterSize(writerFunc(w.data), mirrorChunk)
	return w
}

type writerFunc func(b []byte) (int, error)

func (f writerFunc) Write(b []byte) (int, error) { return f(b) }

func (w *channelWriter) Header() http.Header { return w.header }

func (w *channelWriter) WriteHeader(status int) {
	if w.wrote {
		return
	}
	w.wrote = true
	headers := map[string]string{}
	for k := range w.header {
		headers[k] = w.header.Get(k)
	}
	b, _ := json.Marshal(map[string]any{"status": status, "headers": headers})
	_, _ = w.raw.Write(append([]byte{mirrorHead}, b...)) // the next write has the error too
}

func (w *channelWriter) Write(b []byte) (int, error) {
	w.WriteHeader(http.StatusOK)
	return w.body.Write(b)
}

// data sends b as far as the page takes it, and waits for the page for the rest.
func (w *channelWriter) data(b []byte) (int, error) {
	for sent := 0; sent < len(b); {
		w.mu.Lock()
		for w.credit <= 0 && !w.closed {
			w.change.Wait()
		}
		n := min(len(b)-sent, mirrorChunk, w.credit)
		w.credit -= n
		closed := w.closed
		w.mu.Unlock()
		if closed {
			return sent, io.ErrClosedPipe
		}
		w.msg = append(append(w.msg[:0], mirrorData), b[sent:sent+n]...)
		if _, err := w.raw.Write(w.msg); err != nil {
			return sent, err
		}
		sent += n
	}
	return len(b), nil
}

func (w *channelWriter) end() {
	w.WriteHeader(http.StatusOK)
	if w.body.Flush() == nil {
		_, _ = w.raw.Write([]byte{mirrorEnd})
	}
}

func (w *channelWriter) read(n int) {
	w.mu.Lock()
	w.credit = min(w.credit+n, mirrorWindow)
	w.change.Broadcast()
	w.mu.Unlock()
}

func (w *channelWriter) close() {
	w.mu.Lock()
	w.closed = true
	w.change.Broadcast()
	w.mu.Unlock()
}
