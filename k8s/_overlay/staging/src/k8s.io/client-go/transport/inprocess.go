package transport

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"runtime/debug"
	"strconv"
	"sync"
	"sync/atomic"

	"k8s.io/klog/v2"
	"k8s.io/streaming/pkg/inprocess"
)

// The clients and the servers of tabernetes run in one process, but talked
// TLS and HTTP/2 over the in-memory network: 20 % of the CPU of a boot and
// 11 % of the CPU of kubectl and the controllers at work. Now a client calls
// the handler of the server.
//
// The first request of a transport to a server still goes over the network,
// and the handler is called only after it was answered: that connection
// checked the certificate of the server, so a kubeconfig with a wrong CA fails
// as always. Upgrades (exec, port-forward) need a connection, see
// k8s.io/streaming/pkg/inprocess.

// inProcess has the servers of this process by address.
var inProcess sync.Map

type inProcessServer struct {
	http.Handler
	certs bool
}

// ServeInProcess lets the clients of this process call handler for requests
// to addr (host:port) until stopCh is closed. certs says that the server knows
// its clients by their certificates: the ones that have one stay on the
// network.
func ServeInProcess(addr string, handler http.Handler, certs bool, stopCh <-chan struct{}) error {
	inProcess.Store(addr, inProcessServer{handler, certs})
	go func() {
		<-stopCh
		inProcess.Delete(addr)
	}()
	return inprocess.Serve(addr, handler, certs, stopCh)
}

type inProcessTransport struct {
	http.RoundTripper
	certs    bool     // the client has a certificate
	verified sync.Map // the addresses that the network has answered from
}

func newInProcessTransport(config *Config, rt http.RoundTripper) http.RoundTripper {
	if config.DialHolder != nil || config.Proxy != nil {
		return rt
	}
	return &inProcessTransport{RoundTripper: rt, certs: config.HasCertAuth() || config.HasCertCallback()}
}

// WrappedRoundTripper is for the helpers of apimachinery that look for the
// http.Transport.
func (t *inProcessTransport) WrappedRoundTripper() http.RoundTripper { return t.RoundTripper }

func (t *inProcessTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	v, ok := inProcess.Load(req.URL.Host)
	if !ok || req.URL.Scheme != "https" || req.URL.Opaque != "" || req.Header.Get("Upgrade") != "" {
		return t.RoundTripper.RoundTrip(req)
	}
	s := v.(inProcessServer)
	if s.certs && t.certs {
		return t.RoundTripper.RoundTrip(req)
	}
	if _, ok := t.verified.Load(req.URL.Host); !ok {
		resp, err := t.RoundTripper.RoundTrip(req)
		if err == nil {
			t.verified.Store(req.URL.Host, nil)
		}
		return resp, err
	}
	return callInProcess(s, req)
}

var inProcessTLS = &tls.ConnectionState{Version: tls.VersionTLS13, HandshakeComplete: true, NegotiatedProtocol: "h2"}

func callInProcess(handler http.Handler, req *http.Request) (*http.Response, error) {
	body := req.Body
	if body == nil {
		body = http.NoBody
	}
	if err := req.Context().Err(); err != nil {
		body.Close()
		return nil, err
	}
	// Not a child of the context of the client: its values are not for the
	// server, which may be the client too.
	ctx, cancel := context.WithCancel(context.Background())
	s := &inProcessStream{client: req, ctx: ctx, cancel: cancel, header: http.Header{}, response: make(chan struct{})}
	s.more.L, s.less.L = &s.mu, &s.mu
	s.stop = context.AfterFunc(req.Context(), func() { s.abort(req.Context().Err()) })

	host := req.Host
	if host == "" {
		host = req.URL.Host
	}
	header := req.Header.Clone()
	if header == nil {
		header = http.Header{}
	}
	if _, ok := header["User-Agent"]; !ok {
		header.Set("User-Agent", "Go-http-client/2.0")
	}
	server := (&http.Request{
		Method:        req.Method,
		URL:           &url.URL{Path: req.URL.Path, RawPath: req.URL.RawPath, RawQuery: req.URL.RawQuery},
		Proto:         "HTTP/2.0",
		ProtoMajor:    2,
		Header:        header,
		Body:          body,
		ContentLength: req.ContentLength,
		Host:          host,
		RemoteAddr:    "127.0.0.1:1",
		RequestURI:    req.URL.RequestURI(),
		TLS:           inProcessTLS,
	}).WithContext(ctx)
	if server.Method == "" {
		server.Method = http.MethodGet
	}
	if body != http.NoBody && server.ContentLength == 0 {
		server.ContentLength = -1
	}
	runInProcess(func() { s.serve(handler, server) })

	<-s.response
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.resp == nil {
		return nil, s.err
	}
	return s.resp, nil
}

// inProcessWorkers run the requests. An idle one keeps its stack: the filters
// of kube-apiserver need a deep one, and a new goroutine copies its stack at
// every step of its growth.
var inProcessWorkers = struct {
	work chan func()
	idle atomic.Int32
}{work: make(chan func())}

func runInProcess(f func()) {
	select {
	case inProcessWorkers.work <- f:
		return
	default:
	}
	go func() {
		for {
			f()
			f = nil // do not keep the request
			if inProcessWorkers.idle.Add(1) > 16 {
				inProcessWorkers.idle.Add(-1)
				return
			}
			f = <-inProcessWorkers.work
			inProcessWorkers.idle.Add(-1)
		}
	}()
}

const (
	// inProcessBuffer is what a handler may write ahead of the client.
	inProcessBuffer = 1 << 20
	// inProcessFlush is what it writes before the client sees it without a
	// flush.
	inProcessFlush = 32 << 10
)

// inProcessStream is the http.ResponseWriter of the server and the body of
// the response for the client.
type inProcessStream struct {
	client   *http.Request
	ctx      context.Context // of the request of the server
	cancel   context.CancelFunc
	stop     func() bool   // does not wait for the context of the client anymore
	header   http.Header   // of the handler
	response chan struct{} // closed: resp or err is set

	mu         sync.Mutex
	more, less sync.Cond // the client and the handler wait for them
	status     int
	sent       http.Header // the header at WriteHeader
	resp       *http.Response
	answered   bool
	chunks     [][]byte
	size       int
	done       bool  // the handler has returned
	closed     bool  // the client reads no more
	err        error // for the client
}

func (s *inProcessStream) serve(handler http.Handler, req *http.Request) {
	defer func() {
		var err error
		if r := recover(); r != nil {
			if r != http.ErrAbortHandler {
				klog.Errorf("http: panic serving %s: %v\n%s", req.URL.Path, r, debug.Stack())
			}
			err = errors.New("stream error: the handler was aborted")
		}
		req.Body.Close()
		s.finish(err)
	}()
	handler.ServeHTTP(s, req)
}

func (s *inProcessStream) finish(err error) {
	s.mu.Lock()
	if err == nil {
		s.writeHeader(http.StatusOK)
	}
	s.done = true
	if err != nil && s.err == nil {
		s.err = err
	}
	s.answer()
	s.more.Broadcast()
	s.mu.Unlock()
	s.stop()
	s.cancel()
}

// abort ends the request on behalf of the client.
func (s *inProcessStream) abort(err error) {
	s.mu.Lock()
	s.closed = true
	if s.err == nil {
		s.err = err
	}
	s.chunks, s.size = nil, 0
	if !s.answered {
		s.answered = true
		close(s.response)
	}
	s.more.Broadcast()
	s.less.Broadcast()
	s.mu.Unlock()
	s.cancel()
}

func (s *inProcessStream) Header() http.Header { return s.header }

func (s *inProcessStream) WriteHeader(status int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.writeHeader(status)
}

func (s *inProcessStream) writeHeader(status int) {
	if s.status != 0 || status < 200 { // no informational responses
		return
	}
	s.status, s.sent = status, s.header.Clone()
	if s.sent == nil {
		s.sent = http.Header{}
	}
}

// answer hands the response to the client, once.
func (s *inProcessStream) answer() {
	if s.answered {
		return
	}
	s.answered = true
	defer close(s.response)
	if s.status == 0 {
		return // an error
	}
	length := int64(-1)
	if v := s.sent.Get("Content-Length"); v != "" {
		if n, err := strconv.ParseInt(v, 10, 64); err == nil {
			length = n
		}
	} else if s.done {
		length = int64(s.size)
	}
	if len(s.chunks) > 0 && s.sent.Get("Content-Type") == "" {
		s.sent.Set("Content-Type", http.DetectContentType(s.chunks[0]))
	}
	s.resp = &http.Response{
		Status:        fmt.Sprintf("%d %s", s.status, http.StatusText(s.status)),
		StatusCode:    s.status,
		Proto:         "HTTP/2.0",
		ProtoMajor:    2,
		Header:        s.sent,
		Body:          inProcessBody{s},
		ContentLength: length,
		Request:       s.client,
		TLS:           inProcessTLS,
	}
}

func (s *inProcessStream) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.writeHeader(http.StatusOK)
	if s.closed {
		return 0, errors.New("the client has closed the request")
	}
	if s.client.Method == http.MethodHead || len(p) == 0 {
		return len(p), nil
	}
	if n := len(s.chunks); n > 0 && len(p) <= cap(s.chunks[n-1])-len(s.chunks[n-1]) {
		s.chunks[n-1] = append(s.chunks[n-1], p...)
	} else {
		s.chunks = append(s.chunks, append(make([]byte, 0, max(len(p), min(4096<<min(n, 4), inProcessFlush))), p...))
	}
	s.size += len(p)
	if s.size >= inProcessFlush {
		s.flush()
	}
	for s.size > inProcessBuffer && !s.closed {
		s.less.Wait()
	}
	return len(p), nil
}

func (s *inProcessStream) flush() {
	s.answer()
	s.more.Signal()
}

// Flush and CloseNotify: the filters of kube-apiserver need both.
func (s *inProcessStream) Flush() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.writeHeader(http.StatusOK)
	s.flush()
}

func (s *inProcessStream) CloseNotify() <-chan bool {
	gone := make(chan bool, 1)
	context.AfterFunc(s.ctx, func() { gone <- true })
	return gone
}

// inProcessBody is the body of the response.
type inProcessBody struct{ s *inProcessStream }

func (b inProcessBody) Read(p []byte) (int, error) {
	s := b.s
	s.mu.Lock()
	defer s.mu.Unlock()
	for s.size == 0 && !s.done && !s.closed {
		s.more.Wait()
	}
	if s.size == 0 {
		switch {
		case s.err != nil:
			return 0, s.err
		case s.closed:
			return 0, http.ErrBodyReadAfterClose
		}
		return 0, io.EOF
	}
	n := 0
	for n < len(p) && len(s.chunks) > 0 {
		c := copy(p[n:], s.chunks[0])
		n += c
		if s.chunks[0] = s.chunks[0][c:]; len(s.chunks[0]) == 0 {
			s.chunks[0] = nil
			s.chunks = s.chunks[1:]
		}
	}
	s.size -= n
	s.less.Signal()
	return n, nil
}

func (b inProcessBody) Close() error {
	s := b.s
	s.mu.Lock()
	s.closed = true
	s.chunks, s.size = nil, 0
	s.less.Broadcast()
	s.mu.Unlock()
	s.cancel()
	return nil
}
