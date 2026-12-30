package main

import (
	"bytes"
	"io"
	"syscall/js"
	"testing"
)

func TestDCConnClose(t *testing.T) {
	for _, tc := range []struct {
		name   string
		remote bool
	}{
		{name: "local"},
		{name: "remote", remote: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dc := js.Global().Get("Object").New()
			dc.Set("readyState", "open")
			closes := 0
			closeChannel := js.FuncOf(func(js.Value, []js.Value) any {
				closes++
				dc.Set("readyState", "closed")
				if onClose := dc.Get("onclose"); onClose.Type() == js.TypeFunction {
					onClose.Invoke()
				}
				return nil
			})
			defer closeChannel.Release()
			dc.Set("close", closeChannel)
			c := newDCConn(dc)
			if tc.remote {
				dc.Get("onclose").Invoke()
			}
			c.Close()
			c.Close()
			if closes != 1 {
				t.Fatalf("closed the data channel %d times", closes)
			}
			if !dc.Get("onmessage").IsNull() || !dc.Get("onclose").IsNull() {
				t.Fatal("closed data channel still has callbacks")
			}
			if n, err := c.Read(make([]byte, 1)); n != 0 || err != io.EOF {
				t.Fatalf("read after close: %d, %v", n, err)
			}
		})
	}
}

// What a node sends arrives complete and in order, through a buffer that is used
// again and does not keep the size of a burst.
func TestPortConnBuffer(t *testing.T) {
	port, event := js.Global().Get("Object").New(), js.Global().Get("Object").New()
	nop := js.FuncOf(func(js.Value, []js.Value) any { return nil })
	defer nop.Release()
	port.Set("postMessage", nop)
	port.Set("close", nop)
	c := newPortConn(port)
	var sent, got []byte
	send := func(n int) {
		b := make([]byte, n)
		for i := range b {
			b[i] = byte(len(sent) + i*7)
		}
		sent = append(sent, b...)
		arr := js.Global().Get(uint8ArrayCtr).New(n)
		js.CopyBytesToJS(arr, b)
		event.Set("data", arr.Get("buffer"))
		port.Get("onmessage").Invoke(event)
	}
	read := func(n int) {
		b := make([]byte, n)
		n, err := c.Read(b)
		if err != nil {
			t.Fatal(err)
		}
		got = append(got, b[:n]...)
	}
	for i := range 200 {
		send(1 + i*97)
		read(1 + i*61)
	}
	for len(got) < len(sent) {
		read(32 << 10)
	}
	first := &c.buf[:1][0]
	send(1000)
	read(1000)
	if &c.buf[:1][0] != first {
		t.Error("a new buffer for a message that fits")
	}
	send(3 << 20)
	for len(got) < len(sent) {
		read(100_000)
	}
	if cap(c.buf) > 1<<20 {
		t.Errorf("an empty connection keeps a buffer of %d bytes", cap(c.buf))
	}
	send(10)
	event.Set("data", js.Null())
	port.Get("onmessage").Invoke(event)
	read(100) // what came before the end
	if !bytes.Equal(got, sent) {
		t.Error("the data changed on the way")
	}
	if n, err := c.Read(make([]byte, 1)); n != 0 || err != io.EOF {
		t.Errorf("read after the end: %d, %v", n, err)
	}
}
