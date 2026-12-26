package main

import (
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"syscall/js"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"k8s.io/client-go/rest"
)

// askPort runs a request like the service worker. It returns what sends on the
// port and what reads the next message.
func askPort(t *testing.T, req map[string]any) (send func(any), next func() js.Value) {
	t.Helper()
	return askPortOf(t, serveJS, req)
}

func askPortOf(t *testing.T, serve func(req, port js.Value), req map[string]any) (send func(any), next func() js.Value) {
	t.Helper()
	ch := js.Global().Get("MessageChannel").New()
	port, in := ch.Get("port1"), make(chan js.Value, 100)
	f := js.FuncOf(func(_ js.Value, a []js.Value) any { in <- a[0].Get("data"); return nil })
	port.Set("onmessage", f)
	t.Cleanup(func() { port.Call("close"); f.Release() })
	serve(js.ValueOf(req), ch.Get("port2"))
	return func(v any) { port.Call("postMessage", v) }, func() js.Value {
		t.Helper()
		select {
		case v := <-in:
			return v
		case <-time.After(5 * time.Second):
			t.Fatal("no message")
			return js.Null()
		}
	}
}

func testTarget(t *testing.T, h http.HandlerFunc) string {
	srv := httptest.NewServer(h)
	t.Cleanup(srv.Close)
	return srv.URL[strings.LastIndex(srv.URL, ":")+1:]
}

func TestServeResponse(t *testing.T) {
	gone := make(chan bool, 1)
	target := testTarget(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/big" {
			for range 40 {
				w.Write(make([]byte, 64<<10))
			}
			return
		}
		body, _ := io.ReadAll(r.Body)
		fmt.Fprintf(w, "%s %s %s", r.Method, r.Header.Get("X-A"), body)
		w.(http.Flusher).Flush()
		<-r.Context().Done() // an endless answer
		gone <- true
	})
	request := func(path string) map[string]any {
		return map[string]any{"type": "tabernetes-proxy", "method": "POST", "target": target, "path": path,
			"headers": []any{[]any{"x-a", "1"}}, "body": js.Global().Get("TextEncoder").New().Call("encode", "hi").Get("buffer")}
	}
	send, next := askPort(t, request("/"))
	if v := next(); v.Get("status").Int() != 200 || !v.Get("stream").Bool() {
		t.Fatal("status", v.Get("status"))
	}
	if got := string(bytesOf(next())); got != "POST 1 hi" {
		t.Fatalf("the first chunk: %q", got)
	}
	send(nil)
	select {
	case <-gone:
	case <-time.After(5 * time.Second):
		t.Fatal("the request goes on")
	}

	send, next = askPort(t, request("/big"))
	next()
	size, chunks := 0, 0
	for v := next(); !v.IsNull(); v = next() {
		size += v.Length()
		if chunks++; chunks >= proxyWindow {
			send("more")
		}
	}
	if size != 40*64<<10 {
		t.Fatal(size)
	}

	_, next = askPort(t, map[string]any{"type": "tabernetes-proxy", "method": "GET", "target": "1", "path": "/"})
	if got := next().Get("error").String(); !strings.Contains(got, "nothing answers on localhost:1") {
		t.Fatal(got)
	}
}

func TestAPI(t *testing.T) {
	target := testTarget(t, func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusCreated)
		fmt.Fprintf(w, "%s %s %s %s", r.Method, r.URL.RequestURI(), r.Header.Get("Authorization"), r.Header.Get("User-Agent"))
	})
	podNetOnce.Do(func() {}) // no kubeconfig in the tests
	oldCfg, oldErr := podNetCfg, podNetErr
	podNetCfg, podNetErr = &rest.Config{Host: "http://127.0.0.1:" + target, BearerToken: "admin"}, nil
	t.Cleanup(func() { podNetCfg, podNetErr = oldCfg, oldErr })

	for _, c := range []struct {
		headers []any
		want    string
	}{
		{[]any{[]any{"user-agent", "page"}}, "PUT /api/v1/x?a=%2F Bearer admin page"},
		{[]any{[]any{"authorization", "Bearer own"}, []any{"user-agent", "page"}}, "PUT /api/v1/x?a=%2F Bearer own page"},
	} {
		_, next := askPortOf(t, apiJS, map[string]any{"method": "PUT", "path": "/api/v1/x?a=%2F", "headers": c.headers, "body": nil})
		if v := next(); v.Get("status").Int() != 201 {
			t.Fatal(js.Global().Get("JSON").Call("stringify", v))
		}
		if got := string(bytesOf(next())); got != c.want {
			t.Errorf("got %q, want %q", got, c.want)
		}
	}
}

func TestAPISocket(t *testing.T) {
	up := websocket.Upgrader{Subprotocols: []string{"v5.channel.k8s.io"}}
	target := testTarget(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/exec" {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusNotFound)
			fmt.Fprint(w, `{"kind":"Status","apiVersion":"v1","status":"Failure","message":"pods \"no\" not found","reason":"NotFound","code":404}`)
			return
		}
		c, err := up.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer c.Close()
		c.WriteMessage(websocket.TextMessage, []byte(r.URL.RawQuery+" "+r.Header.Get("Authorization")))
		var size int // as a server that takes each frame for a message
		for {
			_, b, err := c.ReadMessage()
			if err != nil || len(b) > maxChannelWrite+1 || b[0] != 7 {
				return
			}
			if size += len(b) - 1; size == 100000 {
				c.WriteMessage(websocket.TextMessage, []byte("all"))
			}
		}
	})
	podNetOnce.Do(func() {}) // no kubeconfig in the tests
	oldCfg, oldErr := podNetCfg, podNetErr
	podNetCfg, podNetErr = &rest.Config{Host: "http://127.0.0.1:" + target, BearerToken: "admin"}, nil
	t.Cleanup(func() { podNetCfg, podNetErr = oldCfg, oldErr })
	dial := func(path string, protocols ...any) (func(any), func() js.Value) {
		return askPortOf(t, apiJS, map[string]any{"type": "socket", "path": path, "protocols": protocols})
	}

	for token, want := range map[string]string{"": "Bearer admin", bearerProtocol + "b3du": "Bearer own"} {
		protocols := []any{"v5.channel.k8s.io", "v4.channel.k8s.io"}
		if token != "" {
			protocols = append(protocols, token)
		}
		send, next := dial("/exec?command=a&command=b", protocols...)
		if got := next().Get("protocol").String(); got != "v5.channel.k8s.io" {
			t.Fatal(got)
		}
		if got := next().String(); got != "command=a&command=b "+want {
			t.Errorf("got %q, want %q", got, want)
		}
		send(js.Global().Get("Uint8Array").New(100001).Call("fill", 7).Get("buffer"))
		if got := next().String(); got != "all" {
			t.Error(got)
		}
	}
	_, next := dial("/no", "v5.channel.k8s.io")
	if v := next(); !strings.Contains(v.Get("error").String(), `pods "no" not found`) {
		t.Error(js.Global().Get("JSON").Call("stringify", v))
	}
}

func TestServeSocket(t *testing.T) {
	up := websocket.Upgrader{Subprotocols: []string{"chat"}} // checks the origin
	target := testTarget(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/echo" {
			http.NotFound(w, r)
			return
		}
		c, err := up.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer c.Close()
		for {
			kind, b, err := c.ReadMessage()
			if err != nil {
				return
			}
			if string(b) == "bye" {
				c.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(4001, "enough"), time.Now().Add(time.Second))
				return
			}
			c.WriteMessage(kind, b)
		}
	})
	dial := func(path string) (func(any), func() js.Value) {
		return askPort(t, map[string]any{"type": "tabernetes-socket", "target": target, "path": path, "protocols": []any{"other", "chat"}})
	}
	closed := func(v js.Value, code int, reason string) {
		t.Helper()
		if !v.Get("close").Truthy() || v.Get("code").Int() != code || v.Get("reason").String() != reason {
			t.Fatal(js.Global().Get("JSON").Call("stringify", v))
		}
	}
	send, next := dial("/echo")
	if got := next().Get("protocol").String(); got != "chat" {
		t.Fatal(got)
	}
	send("ä")
	if got := next(); got.Type() != js.TypeString || got.String() != "ä" {
		t.Fatal(got)
	}
	send(js.Global().Get("Uint8Array").New(3).Get("buffer"))
	if got := next(); got.Type() != js.TypeObject || got.Length() != 3 {
		t.Fatal(got)
	}
	send(map[string]any{"close": true, "code": 3000, "reason": "done"})
	closed(next(), 3000, "") // gorilla echoes the code only

	send, next = dial("/echo")
	next()
	send("bye")
	closed(next(), 4001, "enough")

	_, next = dial("/other")
	v := next()
	closed(v, 1006, "")
	if got := v.Get("error").String(); got != "the server answers 404 Not Found" {
		t.Fatal(got)
	}
}
