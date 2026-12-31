package main

import (
	"io"
	"net"
	"sync"
	"syscall/js"
	"time"
)

// vmConn is a TCP connection of the network card of a pod VM (which ends
// TCP in JavaScript, ctab/podworker.ts), as a
// net.Conn. It is a connection into the pod (port-forward, exec, a
// connection from another pod) or one that the pod opened (podnet.go).
// It closes each direction on its own: CloseWrite sends a FIN to the pod,
// and Read returns io.EOF once the pod sent its FIN.
//
// What the pod sent waits in one buffer that is used again: a slice per
// message was garbage of the size of the transfer, and the collector took
// 40 % of the time of a download. Read tells the worker of the pod what it
// took (every vmConnReport bytes), and the worker holds the pod back when
// the reader falls behind (wire in podworker.ts), so the buffer stays small.
type vmConn struct {
	h     js.Value // write(data, owned), read(n), end(), close() of vm.ts
	funcs []js.Func

	mu   sync.Mutex
	cond *sync.Cond
	rxBuffer
	taken  int  // read and not reported
	eof    bool // the pod closed its side, or the connection is gone
	closed bool

	connected chan bool
	endOnce   sync.Once
	closeOnce sync.Once
	local     net.Addr
	remote    net.Addr
}

// rxBuffer is what came in and nobody has read, in one buffer that is used
// again.
type rxBuffer struct {
	buf []byte // from off on
	off int
}

func (b *rxBuffer) empty() bool { return b.off == len(b.buf) }

// room returns n bytes at the end of the buffer, for the caller to fill.
func (b *rxBuffer) room(n int) []byte {
	if b.off == len(b.buf) {
		b.buf, b.off = b.buf[:0], 0
	}
	if len(b.buf)+n > cap(b.buf) {
		// the rest moves to the front, of a larger buffer if it has to be
		rest := b.buf[b.off:]
		to := b.buf[:0]
		if len(rest)+n > cap(b.buf) {
			to = make([]byte, 0, max(len(rest)+n, 2*cap(b.buf), 64<<10))
		}
		b.buf, b.off = append(to, rest...), 0
	}
	at := len(b.buf)
	b.buf = b.buf[:at+n]
	return b.buf[at:]
}

// take copies what is there to p.
func (b *rxBuffer) take(p []byte) int {
	n := copy(p, b.buf[b.off:])
	b.off += n
	// a large buffer of a burst does not stay with a connection that is idle
	if b.empty() && cap(b.buf) > 1<<20 {
		b.buf, b.off = nil, 0
	}
	return n
}

var uint8Array = js.Global().Get("Uint8Array")

func newVMConn(local, remote net.Addr) *vmConn {
	c := &vmConn{connected: make(chan bool, 1), local: local, remote: remote}
	c.cond = sync.NewCond(&c.mu)
	return c
}

func (c *vmConn) fn(f func(a []js.Value)) js.Func {
	jf := js.FuncOf(func(_ js.Value, a []js.Value) any { f(a); return nil })
	c.funcs = append(c.funcs, jf)
	return jf
}

// callbacks returns the handlers of vm.ts: connect(), data(bytes), end()
// (the pod sent a FIN) and close() (the connection is gone).
func (c *vmConn) callbacks() (onConnect, onData, onEnd, onClose js.Func) {
	onConnect = c.fn(func([]js.Value) {
		select {
		case c.connected <- true:
		default:
		}
	})
	onData = c.fn(func(a []js.Value) {
		n := a[0].Length()
		c.mu.Lock()
		if !c.eof && !c.closed {
			js.CopyBytesToGo(c.room(n), a[0])
			c.cond.Signal()
		}
		c.mu.Unlock()
	})
	onEnd = c.fn(func([]js.Value) { c.setEOF() })
	onClose = c.fn(func([]js.Value) {
		select {
		case c.connected <- false:
		default:
		}
		c.setEOF()
	})
	return
}

// vmConnReport is how much Read takes before it tells the worker of the
// pod. That is a message through the tab, so not for every Read: a
// connection with less traffic never sends one.
const vmConnReport = 256 << 10

func (c *vmConn) setEOF() {
	c.mu.Lock()
	c.eof = true
	c.cond.Broadcast()
	c.mu.Unlock()
}

func (c *vmConn) Read(b []byte) (int, error) {
	c.mu.Lock()
	for c.empty() && !c.eof && !c.closed {
		c.cond.Wait()
	}
	if c.closed {
		c.mu.Unlock()
		return 0, net.ErrClosed
	}
	if c.empty() {
		c.mu.Unlock()
		return 0, io.EOF
	}
	n := c.take(b)
	report := 0
	if c.taken += n; c.taken >= vmConnReport {
		report, c.taken = c.taken, 0
	}
	c.mu.Unlock()
	if report > 0 {
		c.h.Call("read", report)
	}
	return n, nil
}

func (c *vmConn) Write(b []byte) (int, error) {
	c.mu.Lock()
	closed := c.closed
	c.mu.Unlock()
	if closed {
		return 0, net.ErrClosed
	}
	arr := uint8Array.New(len(b))
	js.CopyBytesToJS(arr, b)
	c.h.Call("write", arr, true)
	return len(b), nil
}

// CloseWrite sends a FIN to the pod; it can still send.
func (c *vmConn) CloseWrite() error {
	c.endOnce.Do(func() { c.h.Call("end") })
	return nil
}

func (c *vmConn) Close() error {
	c.closeOnce.Do(func() {
		c.mu.Lock()
		c.closed = true
		c.buf, c.off = nil, 0
		c.cond.Broadcast()
		c.mu.Unlock()
		c.h.Call("close")
		c.release()
	})
	return nil
}

// release frees the handlers; the worker may still have sent messages
// that are not delivered yet.
func (c *vmConn) release() {
	funcs := c.funcs
	c.funcs = nil
	time.AfterFunc(time.Minute, func() {
		for _, f := range funcs {
			f.Release()
		}
	})
}

func (c *vmConn) LocalAddr() net.Addr                { return c.local }
func (c *vmConn) RemoteAddr() net.Addr               { return c.remote }
func (c *vmConn) SetDeadline(t time.Time) error      { return nil }
func (c *vmConn) SetReadDeadline(t time.Time) error  { return nil }
func (c *vmConn) SetWriteDeadline(t time.Time) error { return nil }

// pipeTCP copies between a and b until both directions ended, and passes a
// FIN on (CloseWrite) where the connection has one.
func pipeTCP(a, b net.Conn) {
	var wg sync.WaitGroup
	cp := func(dst, src net.Conn) {
		defer wg.Done()
		io.Copy(dst, src)
		if cw, ok := dst.(interface{ CloseWrite() error }); ok {
			cw.CloseWrite()
		} else {
			dst.Close()
		}
	}
	wg.Add(2)
	go cp(a, b)
	go cp(b, a)
	wg.Wait()
	a.Close()
	b.Close()
}
