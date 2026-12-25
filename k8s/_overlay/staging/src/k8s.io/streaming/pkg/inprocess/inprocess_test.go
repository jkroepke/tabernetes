package inprocess

import (
	"bufio"
	"crypto/tls"
	"io"
	"net/http"
	"testing"
	"time"
)

func TestInProcessUpgrade(t *testing.T) {
	stop := make(chan struct{})
	const addr = "192.0.2.1:6443"
	if err := Serve(addr, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.TLS == nil {
			t.Error("a request without TLS")
		}
		conn, rw, err := w.(http.Hijacker).Hijack()
		if err != nil {
			t.Error(err)
			return
		}
		defer conn.Close()
		io.WriteString(conn, "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: echo\r\n\r\n")
		line, _ := rw.ReadString('\n')
		io.WriteString(conn, "echo "+line)
	}), true, stop); err != nil {
		t.Fatal(err)
	}

	cert := &tls.Config{Certificates: []tls.Certificate{{}}}
	if Dialer("192.0.2.2:6443", nil) != nil || Dialer(addr, cert) != nil {
		t.Error("another server or a client with a certificate must use TLS")
	}
	conn, err := Dialer(addr, &tls.Config{})(t.Context(), "tcp", addr)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	io.WriteString(conn, "GET / HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: echo\r\n\r\n")
	r := bufio.NewReader(conn)
	resp, err := http.ReadResponse(r, nil)
	if err != nil || resp.StatusCode != http.StatusSwitchingProtocols {
		t.Fatalf("got %v, %v", resp, err)
	}
	io.WriteString(conn, "hello\n")
	if line, err := r.ReadString('\n'); line != "echo hello\n" {
		t.Errorf("got %q, %v", line, err)
	}

	close(stop)
	for Dialer(addr, nil) != nil {
		time.Sleep(time.Millisecond)
	}
}
