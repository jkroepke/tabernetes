package main

import (
	"bytes"
	"context"
	"io"
	"log"
	"log/slog"
	"os"
	"strings"
	"time"

	"github.com/jkroepke/tabernetes/backend/gateway"
)

// The gateway of the pods in the browsers. A page has no sockets, so the worker of a pod sends what the
// pod opens over a data channel "gateway", and this node opens it (backend/gateway/, which the
// backend runs over a WebSocket; ctab/nodegateway.ts). The WebRTC connection says who may: only the tabs of
// the cluster have one. Private networks are out of reach, also the one of this computer,
// unless -gateway-allow names them.

const (
	// msgHello is the first message of the page, and the answer says that this agent is a gateway.
	// It comes again with every ping of the session, so that the page notices a channel whose tab is gone.
	msgHello = 8
	// maxGatewayStreams is how many connections and flows a pod can have.
	maxGatewayStreams = 256
	// featureMirror is behind the hello of this agent: it also gets images for the page (mirror.go).
	featureMirror = 1
)

// channelConn carries the messages of a session over a detached data channel.
type channelConn struct {
	rwc      io.ReadWriteCloser
	buf      []byte
	features byte // behind the hello
}

func (c *channelConn) Read(context.Context) ([]byte, error) {
	n, err := c.rwc.Read(c.buf)
	return bytes.Clone(c.buf[:n]), err
}

func (c *channelConn) Write(ctx context.Context, b []byte) error {
	// the write of a data channel does not end with ctx
	defer context.AfterFunc(ctx, func() {
		if ctx.Err() == context.DeadlineExceeded {
			c.rwc.Close()
		}
	})()
	_, err := c.rwc.Write(b)
	return err
}

func (c *channelConn) Ping(ctx context.Context) error {
	return c.Write(ctx, []byte{msgHello, 0, 0, 0, 0, c.features})
}

// newGateway returns the gateway of this node, or nil when it cannot be one. allow: the flag -gateway-allow.
func newGateway(allow string) *gateway.Config {
	rules, err := gateway.NewRules(strings.FieldsFunc(allow, func(r rune) bool { return r == ',' }), nil)
	if err != nil {
		log.Printf("gateway: %v", err)
		return nil
	}
	dns, err := gateway.NameServer("")
	if err != nil {
		log.Printf("gateway: %v", err)
		return nil
	}
	// The network namespace of the node is new, and its default lets nobody ping without a raw socket.
	_ = os.WriteFile("/proc/sys/net/ipv4/ping_group_range", []byte("0 0"), 0o644)
	if err := gateway.CanPing(); err != nil {
		log.Printf("gateway: the pods in the browser cannot ping: %v", err)
	}
	return &gateway.Config{Rules: rules, NameServer: dns, MaxStreams: maxGatewayStreams}
}

// serveGateway serves one pod until it closes the channel.
func (m *mesh) serveGateway(raw io.ReadWriteCloser) {
	defer raw.Close()
	c := &channelConn{rwc: raw, buf: make([]byte, gateway.MaxMessage), features: featureMirror}
	if m.pods != nil {
		c.features |= featurePods
	}
	stop := context.AfterFunc(m.ctx, func() { raw.Close() })
	defer stop()
	if b, err := c.Read(m.ctx); err != nil || len(b) == 0 || b[0] != msgHello {
		return
	}
	ctx, cancel := context.WithTimeout(m.ctx, 10*time.Second)
	err := c.Ping(ctx)
	cancel()
	if err != nil {
		return
	}
	_ = gateway.Serve(m.ctx, c, *m.gateway, slog.Default())
}
