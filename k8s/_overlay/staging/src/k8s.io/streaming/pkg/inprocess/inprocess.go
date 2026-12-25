// Package inprocess connects the clients and the servers of tabernetes for
// upgraded requests (exec, attach, port-forward). Both run in one process, so
// TLS between them only costs CPU, twice for each byte: kubectl talks to
// kube-apiserver, and that to the kubelet of the tab.
package inprocess

import (
	"context"
	"crypto/tls"
	"net"
	"net/http"
	"sync"
	"time"
)

type server struct {
	addr  string // of the listener without TLS
	certs bool   // the handler looks at the certificate of the client
}

var servers sync.Map // server by the address of its TLS listener

// State is the TLS state of the requests that come without TLS.
var State = &tls.ConnectionState{Version: tls.VersionTLS13, HandshakeComplete: true}

// Serve accepts connections without TLS from the clients of this process,
// which know the server as addr (host:port), until stopCh is closed. certs
// says that the server knows its clients by their certificates: the ones that
// have one go on with TLS.
func Serve(addr string, handler http.Handler, certs bool, stopCh <-chan struct{}) error {
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return err
	}
	srv := &http.Server{
		Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			r.TLS = State
			handler.ServeHTTP(w, r)
		}),
		ReadHeaderTimeout: 32 * time.Second,
	}
	servers.Store(addr, server{l.Addr().String(), certs})
	go srv.Serve(l)
	go func() {
		<-stopCh
		servers.Delete(addr)
		l.Close()
	}()
	return nil
}

// Dialer returns the function that connects to addr without TLS, or nil if
// addr is not a server of this process or needs the certificate in config.
func Dialer(addr string, config *tls.Config) func(ctx context.Context, network, addr string) (net.Conn, error) {
	v, ok := servers.Load(addr)
	if !ok {
		return nil
	}
	s := v.(server)
	if s.certs && config != nil && (len(config.Certificates) > 0 || config.GetClientCertificate != nil) {
		return nil
	}
	return func(ctx context.Context, network, _ string) (net.Conn, error) {
		var d net.Dialer
		return d.DialContext(ctx, network, s.addr)
	}
}
