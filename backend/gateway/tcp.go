package gateway

import (
	"context"
	"errors"
	"io"
	"net"
	"net/netip"
	"sync"
	"syscall"
)

// tcpStream is a TCP connection to a target.
type tcpStream struct {
	c      *session
	id     uint32
	to     netip.AddrPort
	ctx    context.Context
	cancel context.CancelFunc

	mu     sync.Mutex
	change *sync.Cond // something below changed
	up     []byte     // what waits for the target
	ended  bool       // after up comes a FIN
	credit int        // bytes that the client takes
	closed bool
}

func newTCP(c *session, id uint32, to netip.AddrPort) *tcpStream {
	t := &tcpStream{c: c, id: id, to: to, credit: window}
	t.change = sync.NewCond(&t.mu)
	t.ctx, t.cancel = context.WithCancel(c.ctx)
	return t
}

func closeCode(err error) byte {
	if errors.Is(err, syscall.ECONNREFUSED) {
		return closeRefused
	}
	return closeUnreachable
}

func (t *tcpStream) run() {
	defer t.cancel()
	defer t.c.forget(t.id)
	conn, err := (&net.Dialer{Timeout: dialTimeout}).DialContext(t.ctx, "tcp4", t.to.String())
	if err != nil {
		if t.ctx.Err() == nil {
			t.c.log.Debug("no connection", "to", t.to, "error", err)
			t.c.sendClose(t.id, closeCode(err))
		}
		return
	}
	defer conn.Close()
	// close() ends both directions
	defer context.AfterFunc(t.ctx, func() { conn.Close() })()
	t.c.send(msgOpened, t.id, nil)
	up := make(chan error, 1)
	go func() {
		err := t.upload(conn.(*net.TCPConn))
		if err != nil {
			t.close() // the download ends too
		}
		up <- err
	}()
	err = t.download(conn)
	if err != nil {
		t.close()
	}
	if err = errors.Join(err, <-up); err != nil && !t.gone() {
		t.c.sendClose(t.id, closeDone)
	}
}

// gone tells whether the client has closed the stream itself, or is gone.
func (t *tcpStream) gone() bool {
	t.c.mu.Lock()
	defer t.c.mu.Unlock()
	return t.c.ctx.Err() != nil || t.c.streams[t.id] != stream(t)
}

// upload brings what the client sent to the target.
func (t *tcpStream) upload(conn *net.TCPConn) error {
	var b []byte
	owed := 0
	for {
		t.mu.Lock()
		for len(t.up) == 0 && !t.ended && !t.closed {
			t.change.Wait()
		}
		if t.closed {
			t.mu.Unlock()
			return net.ErrClosed
		}
		b, t.up = t.up, b[:0]
		t.mu.Unlock()
		if len(b) == 0 {
			return conn.CloseWrite()
		}
		if _, err := conn.Write(b); err != nil {
			return err
		}
		// not a message for each little write
		if owed += len(b); owed >= window/4 {
			t.c.sendWindow(t.id, owed)
			owed = 0
		}
	}
}

// download brings what the target sends to the client, as far as that takes it.
func (t *tcpStream) download(conn net.Conn) error {
	b := make([]byte, header+chunk)
	for {
		t.mu.Lock()
		for t.credit <= 0 && !t.closed {
			t.change.Wait()
		}
		room := min(t.credit, chunk)
		closed := t.closed
		t.mu.Unlock()
		if closed {
			return net.ErrClosed
		}
		n, err := conn.Read(b[header : header+room])
		if n > 0 {
			t.mu.Lock()
			t.credit -= n
			t.mu.Unlock()
			t.c.sendFrame(msgData, t.id, b[:header+n])
		}
		if errors.Is(err, io.EOF) {
			t.c.send(msgEnd, t.id, nil)
			return nil
		}
		if err != nil {
			return err
		}
	}
}

func (t *tcpStream) receive(data []byte) {
	t.mu.Lock()
	// a client that does not wait for the window would fill the memory
	tooMuch := len(t.up)+len(data) > window
	if !tooMuch && !t.ended {
		t.up = append(t.up, data...)
		t.change.Broadcast()
	}
	t.mu.Unlock()
	if tooMuch {
		t.close()
	}
}

func (t *tcpStream) window(n int) {
	t.mu.Lock()
	t.credit = min(t.credit+n, window)
	t.change.Broadcast()
	t.mu.Unlock()
}

func (t *tcpStream) end() {
	t.mu.Lock()
	t.ended = true
	t.change.Broadcast()
	t.mu.Unlock()
}

func (t *tcpStream) close() {
	t.mu.Lock()
	t.closed = true
	t.change.Broadcast()
	t.mu.Unlock()
	t.cancel()
}
