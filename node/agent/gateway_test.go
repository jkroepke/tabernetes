package main

import (
	"bytes"
	"context"
	"net"
	"testing"
	"time"
)

// The page says hello, and a private network is out of reach.
func TestGateway(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	m := &mesh{ctx: ctx, gateway: newGateway("192.0.2.0/24,198.51.100.7:53")}
	if m.gateway == nil {
		t.Skip("no name server here")
	}
	page, agent := net.Pipe() // each Write is a message, as on a data channel
	page.SetDeadline(time.Now().Add(5 * time.Second))
	done := make(chan struct{})
	go func() { m.serveGateway(agent); close(done) }()

	buf := make([]byte, 100)
	for _, x := range []struct{ send, want []byte }{
		{[]byte{msgHello, 0, 0, 0, 0}, []byte{msgHello, 0, 0, 0, 0, featureMirror}},
		// open stream 1: TCP to 192.168.1.1:80; closed: denied
		{[]byte{1, 0, 0, 0, 1, 6, 192, 168, 1, 1, 0, 80}, []byte{5, 0, 0, 0, 1, 3}},
	} {
		if _, err := page.Write(x.send); err != nil {
			t.Fatal(err)
		}
		n, err := page.Read(buf)
		if err != nil || !bytes.Equal(buf[:n], x.want) {
			t.Fatalf("got %v, %v, want %v", buf[:n], err, x.want)
		}
	}
	cancel() // the node stops
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("the session goes on without the node")
	}
}
