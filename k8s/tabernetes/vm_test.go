package main

import (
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
	cbs["error"].(js.Func).Invoke("boom", false, false, -1)
	if evs := tp.drain(); len(evs) != 1 || evs[0].msg != "boom" || evs[0].i != -1 {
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
