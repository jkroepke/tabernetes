package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"sync"
	"sync/atomic"
	"syscall/js"
	"time"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

// What went into and out of the Wasm, in bytes: the connections of the nodes and
// the kubectl outside of it, and what browserFetch gets. The components talk to each
// other without a network, that does not count. For the meter of a page (web/src/usage.js).
var bytesReceived, bytesSent atomic.Int64

// browserFetch is fetch() of the browser, counted.
func browserFetch(r *http.Request) (*http.Response, error) {
	resp, err := http.DefaultTransport.RoundTrip(r)
	if err != nil {
		return nil, err
	}
	bytesSent.Add(max(r.ContentLength, 0))
	resp.Body = countedBody{resp.Body}
	return resp, nil
}

// countedBody counts the body of an answer while it is read.
type countedBody struct{ io.ReadCloser }

func (b countedBody) Read(p []byte) (int, error) {
	n, err := b.ReadCloser.Read(p)
	bytesReceived.Add(int64(n))
	return n, err
}

// dcConn adapts a browser RTCDataChannel to an io.ReadWriteCloser.
type dcConn struct {
	dc        js.Value
	mu        sync.Mutex
	cond      *sync.Cond
	buf       []byte
	closed    bool
	funcs     []js.Func
	closeOnce sync.Once
}

const (
	dcChunk       = 16 * 1024
	dcHighWater   = 4 * 1024 * 1024
	uint8ArrayCtr = "Uint8Array"
)

func newDCConn(dc js.Value) *dcConn {
	c := &dcConn{dc: dc}
	c.cond = sync.NewCond(&c.mu)
	dc.Set("binaryType", "arraybuffer")
	onMsg := js.FuncOf(func(this js.Value, a []js.Value) any {
		data := a[0].Get("data")
		var b []byte
		if data.Type() == js.TypeString {
			b = []byte(data.String())
		} else {
			arr := js.Global().Get(uint8ArrayCtr).New(data)
			b = make([]byte, arr.Get("length").Int())
			js.CopyBytesToGo(b, arr)
		}
		bytesReceived.Add(int64(len(b)))
		c.mu.Lock()
		c.buf = append(c.buf, b...)
		c.cond.Broadcast()
		c.mu.Unlock()
		return nil
	})
	onClose := js.FuncOf(func(js.Value, []js.Value) any {
		c.Close()
		return nil
	})
	c.funcs = []js.Func{onMsg, onClose}
	dc.Set("onmessage", onMsg)
	dc.Set("onclose", onClose)
	return c
}

func (c *dcConn) Read(p []byte) (int, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	for len(c.buf) == 0 && !c.closed {
		c.cond.Wait()
	}
	if len(c.buf) == 0 {
		return 0, io.EOF
	}
	n := copy(p, c.buf)
	c.buf = c.buf[n:]
	if len(c.buf) == 0 {
		c.buf = nil
	}
	return n, nil
}

func (c *dcConn) Write(p []byte) (int, error) {
	written := 0
	for len(p) > 0 {
		c.mu.Lock()
		closed := c.closed
		c.mu.Unlock()
		if closed || c.dc.Get("readyState").String() != "open" {
			return written, io.ErrClosedPipe
		}
		for c.dc.Get("bufferedAmount").Int() > dcHighWater {
			// A closed channel never drains.
			if c.dc.Get("readyState").String() != "open" {
				return written, io.ErrClosedPipe
			}
			time.Sleep(5 * time.Millisecond)
		}
		n := min(len(p), dcChunk)
		arr := js.Global().Get(uint8ArrayCtr).New(n)
		js.CopyBytesToJS(arr, p[:n])
		c.dc.Call("send", arr)
		bytesSent.Add(int64(n))
		p = p[n:]
		written += n
	}
	return written, nil
}

func (c *dcConn) Close() error {
	c.closeOnce.Do(func() {
		c.mu.Lock()
		c.closed = true
		c.cond.Broadcast()
		c.mu.Unlock()
		c.dc.Set("onmessage", js.Null())
		c.dc.Set("onclose", js.Null())
		c.dc.Call("close")
		for _, f := range c.funcs {
			f.Release()
		}
		c.funcs = nil
	})
	return nil
}

func splice(a, b io.ReadWriteCloser) {
	var once sync.Once
	closeBoth := func() { a.Close(); b.Close() }
	go func() { io.Copy(a, b); once.Do(closeBoth) }()
	go func() { io.Copy(b, a); once.Do(closeBoth) }()
}

// portConn adapts a MessagePort to an io.ReadWriteCloser. It carries the
// connections between the tabs and the control plane in the SharedWorker
// (tabs.go): every message is an ArrayBuffer of data, null ends the
// connection. The buffers are transferred, not copied.
type portConn struct {
	port   js.Value
	mu     sync.Mutex
	cond   *sync.Cond
	buf    []byte
	closed bool
	onMsg  js.Func
}

func newPortConn(port js.Value) *portConn {
	c := &portConn{port: port}
	c.cond = sync.NewCond(&c.mu)
	c.onMsg = js.FuncOf(func(this js.Value, a []js.Value) any {
		data := a[0].Get("data")
		c.mu.Lock()
		defer c.mu.Unlock()
		if data.Type() != js.TypeObject {
			c.closed = true
		} else {
			arr := js.Global().Get(uint8ArrayCtr).New(data)
			n := len(c.buf)
			c.buf = append(c.buf, make([]byte, arr.Get("length").Int())...)
			js.CopyBytesToGo(c.buf[n:], arr)
			bytesReceived.Add(int64(len(c.buf) - n))
		}
		c.cond.Broadcast()
		return nil
	})
	port.Set("onmessage", c.onMsg) // starts the port
	return c
}

func (c *portConn) Read(p []byte) (int, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	for len(c.buf) == 0 && !c.closed {
		c.cond.Wait()
	}
	if len(c.buf) == 0 {
		return 0, io.EOF
	}
	n := copy(p, c.buf)
	c.buf = c.buf[n:]
	if len(c.buf) == 0 {
		c.buf = nil
	}
	return n, nil
}

func (c *portConn) Write(p []byte) (int, error) {
	c.mu.Lock()
	closed := c.closed
	c.mu.Unlock()
	if closed {
		return 0, io.ErrClosedPipe
	}
	arr := js.Global().Get(uint8ArrayCtr).New(len(p))
	js.CopyBytesToJS(arr, p)
	buf := arr.Get("buffer")
	c.port.Call("postMessage", buf, []any{buf})
	bytesSent.Add(int64(len(p)))
	return len(p), nil
}

func (c *portConn) Close() error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed && c.onMsg.IsUndefined() {
		return nil
	}
	c.closed = true
	c.cond.Broadcast()
	c.port.Call("postMessage", js.Null())
	c.port.Call("close")
	// No more messages arrive on a closed port.
	c.port.Set("onmessage", js.Null())
	c.onMsg.Release()
	c.onMsg = js.Func{}
	return nil
}

// newJSConn wraps what JS hands over for a connection: an RTCDataChannel
// (join) or a MessagePort (tabs.go).
func newJSConn(v js.Value) io.ReadWriteCloser {
	if v.Get("bufferedAmount").Type() == js.TypeNumber {
		return newDCConn(v)
	}
	return newPortConn(v)
}

// attachChannel is called from JS for every data channel the node agent opens.
func attachChannel(dc js.Value) {
	attach(newDCConn(dc), dc.Get("label").String())
}

// attach connects a connection that the other side opened to its target:
// "api" tunnels to the kube-apiserver.
func attach(conn io.ReadWriteCloser, label string) {
	go func() {
		var target string
		switch label {
		case "api":
			target = "127.0.0.1:6443"
		default:
			fmt.Fprintln(os.Stderr, "tabernetes: unknown connection", label)
			conn.Close()
			return
		}
		tcp, err := net.DialTimeout("tcp", target, 10*time.Second)
		if err != nil {
			fmt.Fprintln(os.Stderr, "tabernetes: tunnel dial:", err)
			conn.Close()
			return
		}
		splice(conn, tcp)
	}()
}

type joinedNode struct {
	name string
	ip   string
	ln   net.Listener

	mu   sync.Mutex
	open js.Value // JS function(label) => Promise<RTCDataChannel or MessagePort>
	net  *nodeNet // the way of packets to its pods (nodenet.go), or nil
}

func (jn *joinedNode) setOpen(open js.Value) {
	jn.mu.Lock()
	jn.open = open
	jn.mu.Unlock()
}

func (jn *joinedNode) openChannel(label string) js.Value {
	jn.mu.Lock()
	open := jn.open
	jn.mu.Unlock()
	return open.Invoke(label)
}

var (
	nodesMu  sync.Mutex
	nodes    = map[string]*joinedNode{}
	nextNode = 2
)

// prepareJoin creates a bootstrap token and allocates an IP for a new node.
// The returned listener on <ip>:10250 forwards apiserver->kubelet connections
// through a data channel created by the JS side. A relay URL pairs the node
// (join --keep, paired.go): the answer has the topic and the key for it.
func (c *cluster) prepareJoin(open js.Value, relay string) (map[string]any, error) {
	nodesMu.Lock()
	n := nextNode
	nextNode++
	nodesMu.Unlock()
	if n > 250 {
		return nil, errors.New("too many nodes")
	}
	name := fmt.Sprintf("node-%d", n-1)
	ip := fmt.Sprintf("100.80.0.%d", n)

	id, secret := randToken(6), randToken(16)
	var pair *pairing
	if relay != "" {
		// The topic is the address of the node on the relay, the key
		// encrypts what goes through it: the relay sees neither the offers
		// nor the addresses in them.
		pair = &pairing{Kind: "node", Name: name, IP: ip, Relay: relay, Topic: "tabernetes-" + randToken(24), Key: randKey()}
		if err := savePairing(context.Background(), *pair); err != nil {
			return nil, fmt.Errorf("saving the pairing: %w", err)
		}
	}
	if err := createBootstrapToken(context.Background(), id, secret); err != nil {
		return nil, fmt.Errorf("creating the bootstrap token: %w", err)
	}

	ln, err := net.Listen("tcp", ip+":10250")
	if err != nil {
		return nil, err
	}
	jn := &joinedNode{name: name, ip: ip, open: open, ln: ln}
	nodesMu.Lock()
	nodes[name] = jn
	nodesMu.Unlock()
	go jn.serve()

	info := map[string]any{
		"name":   name,
		"ip":     ip,
		"token":  id + "." + secret,
		"ca":     string(c.ca.caPEM),
		"caHash": c.ca.caHash(),
	}
	if pair != nil {
		info["pairing"] = pair.js()
	}
	if flannel, err := flannelConfig(context.Background()); err == nil {
		info["flannel"] = flannel
	}
	return info, nil
}

// flannelConfig has what a node in a tab needs to be Ready before its flannel
// pod runs (node/agent/cni.go). Without flannel there is an error.
func flannelConfig(ctx context.Context) (map[string]any, error) {
	cs, err := adminClient()
	if err != nil {
		return nil, err
	}
	cm, err := cs.CoreV1().ConfigMaps("kube-flannel").Get(ctx, "kube-flannel-cfg", metav1.GetOptions{})
	if err != nil {
		return nil, err
	}
	return map[string]any{"cni": cm.Data["cni-conf.json"], "net": cm.Data["net-conf.json"]}, nil
}

func createBootstrapToken(ctx context.Context, id, secret string) error {
	cs, err := adminClient()
	if err != nil {
		return err
	}
	_, err = cs.CoreV1().Secrets("kube-system").Create(ctx, &corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{Name: "bootstrap-token-" + id},
		Type:       corev1.SecretTypeBootstrapToken,
		StringData: map[string]string{
			"token-id":                       id,
			"token-secret":                   secret,
			"expiration":                     time.Now().Add(2 * time.Hour).UTC().Format(time.RFC3339),
			"usage-bootstrap-authentication": "true",
			"usage-bootstrap-signing":        "true",
			"auth-extra-groups":              "system:bootstrappers:tabernetes:default-node-token",
		},
	}, metav1.CreateOptions{})
	return err
}

func (jn *joinedNode) serve() {
	for {
		tcp, err := jn.ln.Accept()
		if err != nil {
			return
		}
		go func() {
			ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
			defer cancel()
			dc, err := awaitPromise(ctx, jn.openChannel("kubelet:10250"))
			if err != nil {
				fmt.Fprintln(os.Stderr, "tabernetes: opening kubelet channel:", err)
				tcp.Close()
				return
			}
			splice(newJSConn(dc), tcp)
		}()
	}
}

func awaitPromise(ctx context.Context, p js.Value) (js.Value, error) {
	type result struct {
		v   js.Value
		err error
	}
	if p.Type() != js.TypeObject || p.Get("then").Type() != js.TypeFunction {
		return js.Undefined(), errors.New("not a promise")
	}
	ch := make(chan result, 1)
	var then, catch js.Func
	then = js.FuncOf(func(_ js.Value, a []js.Value) any {
		ch <- result{v: a[0]}
		then.Release()
		catch.Release()
		return nil
	})
	catch = js.FuncOf(func(_ js.Value, a []js.Value) any {
		ch <- result{err: jsError(a)}
		then.Release()
		catch.Release()
		return nil
	})
	p.Call("then", then, catch)
	select {
	case r := <-ch:
		return r.v, r.err
	case <-ctx.Done():
		return js.Undefined(), ctx.Err()
	}
}
