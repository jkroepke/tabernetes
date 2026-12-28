package main

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"syscall/js"
	"time"

	"github.com/gorilla/websocket"
	"k8s.io/client-go/rest"
	clientws "k8s.io/client-go/transport/websocket"
)

// serveJS backs tabernetes.serve(request, port): it runs a request of the service
// worker of proxy (web/proxy-sw.js) and answers on its MessagePort. A
// WebSocket of a page comes the same way, straight from the page.
func serveJS(req, port js.Value) {
	servePort(port, func(ctx context.Context, p *proxyPort) {
		if req.Get("type").String() == "tabernetes-socket" {
			p.socket(ctx, req)
			return
		}
		p.response(proxyDo(ctx, req.Get("method").String(), req.Get("target").String(), req.Get("path").String(), headerOf(req.Get("headers")), bytesOf(req.Get("body"))))
	})
}

// apiJS backs tabernetes.api(request, port): a request {method, path, headers,
// body} to kube-apiserver as the admin of the terminal, for the npm package, or a
// WebSocket {type: "socket", path, protocols}. It answers like serveJS. It is a call
// of its own, and not a target of serveJS, because the pages of the pods can make
// requests there.
func apiJS(req, port js.Value) {
	servePort(port, func(ctx context.Context, p *proxyPort) {
		if req.Get("type").Equal(js.ValueOf("socket")) {
			p.apiSocket(ctx, req)
			return
		}
		p.response(apiDo(ctx, req.Get("method").String(), req.Get("path").String(), headerOf(req.Get("headers")), bytesOf(req.Get("body"))))
	})
}

// apiDo sends a request to kube-apiserver. A page that sends an Authorization
// header is the user of that token, all others are the admin.
func apiDo(ctx context.Context, method, path string, header http.Header, body []byte) (*http.Response, error) {
	cfg, _, err := podNetClient()
	if err != nil {
		return nil, err
	}
	rt, err := rest.TransportFor(cfg) // client-go keeps the connection
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, method, cfg.Host+path, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header = header
	return rt.RoundTrip(req)
}

// servePort runs a request that is answered on port, until the page wants no
// more of it.
func servePort(port js.Value, run func(context.Context, *proxyPort)) {
	p := &proxyPort{port: port}
	p.cond = sync.NewCond(&p.mu)
	ctx, cancel := context.WithCancel(context.Background())
	onmessage := js.FuncOf(func(_ js.Value, a []js.Value) any {
		d := a[0].Get("data")
		if a[0].Get("type").String() == "close" || d.IsNull() {
			d = js.Null()
			cancel()
		}
		p.push(d)
		return nil
	})
	// null: the page wants no more. Chrome also tells when it is gone.
	port.Set("onclose", onmessage)
	port.Set("onmessage", onmessage)
	go func() {
		defer func() {
			cancel()
			port.Call("close")
			onmessage.Release()
		}()
		run(ctx, p)
	}()
}

// proxyPort is the MessagePort of a request. The messages wait in a queue,
// because the event loop of JavaScript must not block.
type proxyPort struct {
	port js.Value
	mu   sync.Mutex
	cond *sync.Cond
	in   []js.Value
}

func (p *proxyPort) push(v js.Value) {
	p.mu.Lock()
	p.in = append(p.in, v)
	p.mu.Unlock()
	p.cond.Signal()
}

func (p *proxyPort) next() js.Value {
	p.mu.Lock()
	defer p.mu.Unlock()
	for len(p.in) == 0 {
		p.cond.Wait()
	}
	v := p.in[0]
	p.in = p.in[1:]
	return v
}

func (p *proxyPort) send(v any) { p.port.Call("postMessage", v) }

func (p *proxyPort) sendBytes(b []byte) {
	arr := js.Global().Get("Uint8Array").New(len(b))
	js.CopyBytesToJS(arr, b)
	p.port.Call("postMessage", arr, []any{arr.Get("buffer")})
}

// proxyWindow is how many chunks of a body may be on the way. The service
// worker sends "more" for each one that the page has read.
const proxyWindow = 16

// response sends {status, statusText, headers, stream: true}, then the body in
// chunks as they come, and null at its end. So the page sees the lines of a log
// or the events of an EventSource at once.
func (p *proxyPort) response(resp *http.Response, err error) {
	if err != nil {
		p.send(map[string]any{"error": err.Error()})
		return
	}
	defer resp.Body.Close()
	head := responseJS(resp)
	head["stream"] = true
	p.send(head)
	buf := make([]byte, 64<<10)
	for window := proxyWindow; ; {
		if window == 0 {
			if p.next().IsNull() {
				return
			}
			window++
		}
		n, err := resp.Body.Read(buf)
		if n > 0 {
			p.sendBytes(buf[:n])
			window--
		}
		if err == io.EOF {
			p.send(js.Null())
			return
		}
		if err != nil {
			p.send(map[string]any{"error": err.Error()})
			return
		}
	}
}

// socket connects the WebSocket of a page. The page gets {open, protocol},
// then strings and Uint8Arrays, and {close, code, reason, error} at the end.
// It sends strings, ArrayBuffers and {close, code, reason}.
func (p *proxyPort) socket(ctx context.Context, r js.Value) {
	u, err := url.Parse(proxyURL(r.Get("target").String(), r.Get("path").String()))
	if err != nil {
		p.closed(websocket.CloseAbnormalClosure, "", err.Error())
		return
	}
	d := websocket.Dialer{
		NetDialContext:   dialProxy,
		TLSClientConfig:  &tls.Config{InsecureSkipVerify: true}, // #nosec G402 -- as proxyClient
		HandshakeTimeout: time.Minute,
		Jar:              proxyClient.Jar,
	}
	for i := range r.Get("protocols").Length() {
		d.Subprotocols = append(d.Subprotocols, r.Get("protocols").Index(i).String())
	}
	h := headerOf(r.Get("headers"))
	h.Set("Origin", u.Scheme+"://"+u.Host)
	u.Scheme = strings.Replace(u.Scheme, "http", "ws", 1)
	conn, resp, err := d.DialContext(ctx, u.String(), h)
	if err != nil {
		msg := err.Error()
		if resp != nil {
			msg = "the server answers " + resp.Status
		}
		p.closed(websocket.CloseAbnormalClosure, "", msg)
		return
	}
	p.messages(conn, conn.WriteMessage)
}

// bearerProtocol is how a browser sends a token to kube-apiserver with a WebSocket,
// which cannot have headers.
const bearerProtocol = "base64url.bearer.authorization.k8s.io."

// apiSocket connects a WebSocket of the page to kube-apiserver, as the admin of the
// terminal or as the user of the token in the protocols. The messages are the ones of
// socket.
func (p *proxyPort) apiSocket(ctx context.Context, r js.Value) {
	conn, err := dialAPI(ctx, r)
	if err != nil {
		p.closed(websocket.CloseAbnormalClosure, "", err.Error())
		return
	}
	p.messages(conn, writeChannel(conn))
}

// maxChannelWrite is what fits into one frame of the client: it sends a longer message
// in several, and kube-apiserver takes each of them for a message with a channel.
const maxChannelWrite = 32 << 10

// writeChannel writes a message of the channel protocols of Kubernetes, whose first
// byte is the channel. A channel is a stream, so a long message may be several.
func writeChannel(conn *websocket.Conn) func(int, []byte) error {
	return func(kind int, b []byte) error {
		for strings.HasSuffix(conn.Subprotocol(), "channel.k8s.io") && len(b) > maxChannelWrite+1 {
			if err := conn.WriteMessage(kind, b[:maxChannelWrite+1]); err != nil {
				return err
			}
			b[maxChannelWrite] = b[0]
			b = b[maxChannelWrite:]
		}
		return conn.WriteMessage(kind, b)
	}
}

func dialAPI(ctx context.Context, r js.Value) (*websocket.Conn, error) {
	cfg, _, err := podNetClient()
	if err != nil {
		return nil, err
	}
	rt, holder, err := clientws.RoundTripperFor(cfg)
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, cfg.Host+r.Get("path").String(), nil)
	if err != nil {
		return nil, err
	}
	var protocols []string
	for i := range r.Get("protocols").Length() {
		protocol := r.Get("protocols").Index(i).String()
		if token, ok := strings.CutPrefix(protocol, bearerProtocol); ok {
			b, err := base64.RawURLEncoding.DecodeString(token)
			if err != nil {
				return nil, fmt.Errorf("the token in the protocols: %w", err)
			}
			req.Header.Set("Authorization", "Bearer "+string(b))
			continue
		}
		protocols = append(protocols, protocol)
	}
	return clientws.Negotiate(rt, holder, req, protocols...)
}

// messages passes on what a WebSocket and its page send, until one of them ends.
func (p *proxyPort) messages(conn *websocket.Conn, write func(int, []byte) error) {
	defer conn.Close()
	p.send(map[string]any{"open": true, "protocol": conn.Subprotocol()})

	go func() {
		for {
			v := p.next()
			var err error
			switch {
			case v.IsNull(): // the page is gone
				conn.Close()
				return
			case v.Type() == js.TypeString:
				err = write(websocket.TextMessage, []byte(v.String()))
			case v.Get("close").Truthy():
				b := []byte{}
				if code := v.Get("code"); code.Type() == js.TypeNumber {
					b = websocket.FormatCloseMessage(code.Int(), v.Get("reason").String())
				}
				err = conn.WriteControl(websocket.CloseMessage, b, time.Now().Add(10*time.Second))
				// a server that does not answer the close
				time.AfterFunc(10*time.Second, func() { conn.Close() })
			default:
				err = write(websocket.BinaryMessage, bytesOf(v))
			}
			if err != nil {
				conn.Close() // ends the loop below
				return
			}
		}
	}()
	for {
		kind, b, err := conn.ReadMessage()
		if err != nil {
			code, reason := websocket.CloseAbnormalClosure, ""
			var ce *websocket.CloseError
			if errors.As(err, &ce) {
				code, reason = ce.Code, ce.Text
			}
			p.closed(code, reason, "")
			p.push(js.Null()) // ends the writer
			return
		}
		if kind == websocket.TextMessage {
			p.send(string(b))
		} else {
			p.sendBytes(b)
		}
	}
}

func (p *proxyPort) closed(code int, reason, err string) {
	p.send(map[string]any{"close": true, "code": code, "reason": reason, "error": err})
}

// proxyDo sends a request to a target of web/src/proxy.ts. The body may take
// longer than the timeout.
func proxyDo(ctx context.Context, method, target, path string, header http.Header, body []byte) (*http.Response, error) {
	ctx, cancel := context.WithCancel(ctx)
	defer time.AfterFunc(proxyTimeout, cancel).Stop()
	req, err := http.NewRequestWithContext(ctx, method, proxyURL(target, path), bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header = header
	resp, err := proxyClient.Do(req)
	if err != nil {
		if _, aerr := strconv.Atoi(target); aerr == nil {
			return nil, fmt.Errorf("nothing answers on localhost:%s (kubectl port-forward ... %s:<pod port> &): %v", target, target, err)
		}
		return nil, err
	}
	return resp, nil
}

// headerOf reads a list of [name, value].
func headerOf(l js.Value) http.Header {
	header := http.Header{}
	if !l.Truthy() {
		return header
	}
	for i := range l.Length() {
		kv := l.Index(i)
		if k := kv.Index(0).String(); !hopHeaders[strings.ToLower(k)] {
			header.Add(k, kv.Index(1).String())
		}
	}
	return header
}

// bytesOf copies an ArrayBuffer or a Uint8Array, and null to nothing.
func bytesOf(v js.Value) []byte {
	if !v.Truthy() {
		return nil
	}
	if v.InstanceOf(js.Global().Get("ArrayBuffer")) {
		v = js.Global().Get("Uint8Array").New(v)
	}
	b := make([]byte, v.Length())
	js.CopyBytesToGo(b, v)
	return b
}

// responseJS is {status, statusText, headers} of an answer.
func responseJS(resp *http.Response) map[string]any {
	headers := []any{}
	for k, vs := range resp.Header {
		if hopHeaders[strings.ToLower(k)] {
			continue
		}
		for _, v := range vs {
			headers = append(headers, []any{k, v})
		}
	}
	statusText, _ := strings.CutPrefix(resp.Status, fmt.Sprintf("%d ", resp.StatusCode))
	return map[string]any{"status": resp.StatusCode, "statusText": statusText, "headers": headers}
}
