package main

import (
	"bytes"
	"io"
	"strings"
	"syscall/js"
	"testing"
)

// A call of the page that does not fit must not panic: that would end the
// control plane.
func TestVMCallbacksBadCalls(t *testing.T) {
	tp := &tabPod{notify: make(chan struct{}, 1)}
	v := &vmPod{tp: tp, gen: 3}
	cbs := v.callbacks()
	defer func() {
		for _, f := range v.funcs {
			f.Release()
		}
	}()
	for name, args := range map[string][]any{
		"error":   {"boom", false}, // too few
		"exit":    {},
		"started": {js.Undefined()}, // no number
		"pulled":  {0, js.Null()},
		"dns":     {js.Undefined(), js.Undefined()},
		"dial":    {1, "TCP"},
	} {
		cbs[name].(js.Func).Invoke(args...)
		evs := tp.drain()
		if len(evs) != 1 || evs[0].kind != "error" || evs[0].i != -1 || evs[0].gen != 3 || !strings.HasPrefix(evs[0].msg, "a message of the VM worker: ") {
			t.Errorf("%s: %+v", name, evs)
		}
	}
	cbs["error"].(js.Func).Invoke("boom", false, false, -1, "")
	if evs := tp.drain(); len(evs) != 1 || evs[0].msg != "boom" || evs[0].i != -1 || evs[0].volume != "" {
		t.Errorf("error: %+v", evs)
	}
}

func TestJSError(t *testing.T) {
	for want, v := range map[string]js.Value{
		"boom":      js.Global().Get("Error").New("boom"),
		"text":      js.ValueOf("text"),
		"undefined": js.Undefined(),
		"null":      js.Null(),
	} {
		if got := jsError([]js.Value{v}).Error(); got != want {
			t.Errorf("%q, want %q", got, want)
		}
	}
}

// What the pod sends comes out of Read in order, whatever the sizes of the
// pieces and of the reads are, and the worker of the pod learns how much
// was read.
func TestVMConnBuffer(t *testing.T) {
	c := newVMConn(nil, nil)
	reported := 0
	read := js.FuncOf(func(_ js.Value, a []js.Value) any { reported += a[0].Int(); return nil })
	defer read.Release()
	c.h = js.ValueOf(map[string]any{"read": read})
	_, onData, onEnd, _ := c.callbacks()
	var want, got []byte
	b := make([]byte, 100<<10)
	for i := range 300 {
		piece := make([]byte, 1+i*977%(70<<10))
		for j := range piece {
			piece[j] = byte(i + j)
		}
		want = append(want, piece...)
		arr := uint8Array.New(len(piece))
		js.CopyBytesToJS(arr, piece)
		onData.Invoke(arr)
		if i%3 == 0 {
			n, err := c.Read(b[:1+i*311%len(b)])
			if err != nil {
				t.Fatal(err)
			}
			got = append(got, b[:n]...)
		}
	}
	if held := len(c.buf) - c.off; held != len(want)-len(got) {
		t.Fatalf("the buffer holds %d bytes, want %d", held, len(want)-len(got))
	}
	onEnd.Invoke()
	rest, err := io.ReadAll(c)
	if err != nil {
		t.Fatal(err)
	}
	if got = append(got, rest...); !bytes.Equal(got, want) {
		t.Fatalf("read %d bytes, want %d, or other bytes", len(got), len(want))
	}
	if left := len(want) - reported; left < 0 || left >= vmConnReport {
		t.Fatalf("%d of %d bytes reported as read", reported, len(want))
	}
	if cap(c.buf) > 1<<20 {
		t.Fatalf("an empty connection keeps a buffer of %d bytes", cap(c.buf))
	}
}
