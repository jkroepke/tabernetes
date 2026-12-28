package gateway

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"log/slog"
	"net/netip"
	"sync"
	"time"
)

// The protocol: every message starts with its type (1 byte) and
// the number of a stream (4 bytes, big endian), which the client picks and never uses again.
// web/src/gateway.js is the other end. A stream is a TCP connection, a UDP flow (one local and one
// remote port), or a ping (one ID and one address).
const (
	msgOpen   = 1 // client: protocol number of IP (1 byte), IPv4 address (4), port (2; 0 for a ping)
	msgOpened = 2 // server: the TCP connection is there
	msgData   = 3 // both: bytes of TCP, a datagram, or a ping (sequence number (2) and payload) and its reply
	msgEnd    = 4 // both, TCP: no more data from this side (a FIN)
	msgClose  = 5 // both: the stream is gone; the server sends why (1 byte)
	msgWindow = 6 // both, TCP: the receiver takes so many bytes more (4)
	msgDNS    = 7 // client: 6 or 17 (1), a DNS message; server: the answer, empty when there is none
)

// Why a stream is gone.
const (
	closeDone        = 0 // idle, or reset by the other end
	closeRefused     = 1 // nothing listens on the port
	closeUnreachable = 2 // no answer or no route
	closeDenied      = 3 // by the rules of this server
)

const (
	protoICMP = 1
	protoTCP  = 6
	protoUDP  = 17
)

const (
	header = 5
	// window is how many bytes of a TCP connection may be on their way in one direction, without
	// msgWindow. It bounds what this server keeps for a target that reads slowly.
	window = 1 << 20
	// chunk is what one message carries of TCP: what a packet of the kernel in the pod can hold.
	chunk = 60 << 10

	dialTimeout  = 10 * time.Second
	writeTimeout = 30 * time.Second
	pingEvery    = 30 * time.Second
	// queries at the same time, per client
	maxQueries = 32
)

// idleTimeout ends a UDP flow or a ping without packets, as the client does (UDP_STREAM_TIMEOUT in
// wasmkernel/host/flows.mjs).
var idleTimeout = 120 * time.Second

// stream is one of the open ones. The session calls it from one goroutine, which must not wait.
type stream interface {
	receive(data []byte)
	window(n int)
	end()
	close()
}

// ErrProtocol is the end of a client that sends something else.
var ErrProtocol = errors.New("no message of the gateway")

// Conn carries whole messages between a client and this server, such as a WebSocket or a data channel.
type Conn interface {
	// Read returns the next message, which then belongs to the session.
	Read(ctx context.Context) ([]byte, error)
	// Write sends a message, and waits while the client does not read. It must not keep the message after
	// it returned. Several goroutines call it.
	Write(ctx context.Context, message []byte) error
	// Ping returns when the client has answered. Nobody else tells that it is gone.
	Ping(ctx context.Context) error
}

// MaxMessage is the size of the largest message of a client.
const MaxMessage = header + 1 + 65535

// Config is what the clients may do.
type Config struct {
	Rules      *Rules
	NameServer string // IP:port (NameServer)
	MaxStreams int    // of a client
}

// Serve opens what a client asks for, until it is gone or ctx ends. It does not close conn.
func Serve(ctx context.Context, conn Conn, config Config, log *slog.Logger) error {
	return newSession(ctx, conn, config, log).run()
}

// session is one client: a pod, or the DNS of a cluster.
type session struct {
	ctx     context.Context
	cancel  context.CancelCauseFunc
	config  Config
	conn    Conn
	log     *slog.Logger
	queries chan struct{}

	mu      sync.Mutex
	streams map[uint32]stream
}

func newSession(ctx context.Context, conn Conn, config Config, log *slog.Logger) *session {
	c := &session{config: config, conn: conn, log: log, queries: make(chan struct{}, maxQueries), streams: map[uint32]stream{}}
	c.ctx, c.cancel = context.WithCancelCause(ctx)
	return c
}

// run reads the messages until the client is gone.
func (c *session) run() error {
	defer func() {
		c.cancel(nil)
		c.mu.Lock()
		defer c.mu.Unlock()
		for _, st := range c.streams {
			st.close()
		}
	}()
	go c.keepAlive()
	for {
		m, err := c.conn.Read(c.ctx)
		if err != nil {
			if cause := context.Cause(c.ctx); cause != nil {
				err = cause
			}
			return err
		}
		if len(m) < header {
			return ErrProtocol
		}
		c.handle(m[0], binary.BigEndian.Uint32(m[1:]), m[header:])
	}
}

// keepAlive notices a client that is gone without a word, and keeps a proxy in between from ending
// a quiet connection.
func (c *session) keepAlive() {
	t := time.NewTicker(pingEvery)
	defer t.Stop()
	for {
		select {
		case <-c.ctx.Done():
			return
		case <-t.C:
		}
		ctx, cancel := context.WithTimeout(c.ctx, writeTimeout)
		err := c.conn.Ping(ctx)
		cancel()
		if err != nil {
			c.cancel(fmt.Errorf("no answer to a ping: %w", err))
			return
		}
	}
}

func (c *session) handle(typ byte, id uint32, p []byte) {
	switch typ {
	case msgOpen:
		if len(p) == 7 {
			c.open(id, p[0], netip.AddrPortFrom(netip.AddrFrom4([4]byte(p[1:5])), binary.BigEndian.Uint16(p[5:])))
		}
		return
	case msgDNS:
		if len(p) > 0 {
			c.dns(id, p[0], p[1:])
		}
		return
	}
	c.mu.Lock()
	st := c.streams[id]
	c.mu.Unlock()
	if st == nil {
		return // closed here, and the client did not know it yet
	}
	switch typ {
	case msgData:
		st.receive(p)
	case msgEnd:
		st.end()
	case msgWindow:
		if len(p) == 4 {
			st.window(int(binary.BigEndian.Uint32(p)))
		}
	case msgClose:
		c.forget(id)
		st.close()
	}
}

func (c *session) open(id uint32, proto byte, to netip.AddrPort) {
	log := c.log.With("proto", proto, "to", to)
	if !c.config.Rules.allows(to) {
		log.Debug("denied")
		c.sendClose(id, closeDenied)
		return
	}
	c.mu.Lock()
	_, taken := c.streams[id]
	full := len(c.streams) >= c.config.MaxStreams
	c.mu.Unlock()
	if taken || full {
		log.Warn("not opened: too many streams, or a number that is in use")
		c.sendClose(id, closeUnreachable)
		return
	}
	log.Debug("open")
	var st stream
	var err error
	switch proto {
	case protoTCP:
		st = newTCP(c, id, to)
	case protoUDP:
		st, err = newUDP(c, id, to)
	case protoICMP:
		st, err = newPing(c, id, to.Addr())
	default:
		err = errors.New("unknown protocol")
	}
	if err != nil {
		log.Warn("not opened", "error", err)
		c.sendClose(id, closeUnreachable)
		return
	}
	c.mu.Lock()
	c.streams[id] = st
	c.mu.Unlock()
	switch st := st.(type) {
	case *tcpStream:
		go st.run()
	case *packetStream:
		go st.run()
	}
}

func (c *session) dns(id uint32, proto byte, query []byte) {
	select {
	case c.queries <- struct{}{}:
	default:
		c.send(msgDNS, id, nil)
		return
	}
	go func() {
		defer func() { <-c.queries }()
		answer, err := resolve(c.ctx, c.config.NameServer, proto, query)
		if err != nil {
			c.log.Debug("no answer of the name server", "error", err)
			answer = nil
		}
		c.send(msgDNS, id, answer)
	}()
}

func (c *session) forget(id uint32) {
	c.mu.Lock()
	delete(c.streams, id)
	c.mu.Unlock()
}

func (c *session) send(typ byte, id uint32, p []byte) {
	c.sendFrame(typ, id, append(make([]byte, header, header+len(p)), p...))
}

// sendFrame sends b, whose first bytes are free for the header. It waits while the client does not
// read, and ends the session if that takes too long.
func (c *session) sendFrame(typ byte, id uint32, b []byte) {
	b[0] = typ
	binary.BigEndian.PutUint32(b[1:], id)
	ctx, cancel := context.WithTimeout(c.ctx, writeTimeout)
	defer cancel()
	if err := c.conn.Write(ctx, b); err != nil {
		c.cancel(fmt.Errorf("write: %w", err))
	}
}

func (c *session) sendClose(id uint32, why byte) { c.send(msgClose, id, []byte{why}) }

func (c *session) sendWindow(id uint32, n int) {
	c.send(msgWindow, id, binary.BigEndian.AppendUint32(nil, uint32(n)))
}
