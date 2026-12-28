package main

import (
	"io"
	"slices"
	"sync"

	"github.com/pion/webrtc/v4"
)

// maxStreams is the number of streams that the agent can open on a peer: the
// even IDs, because it answers the offer of the tab and so is the DTLS client
// (RFC 8832, section 6).
const maxStreams = 32767

// apiChannel makes a data channel to the kube-apiserver. It picks the ID: on its
// own, pion takes the lowest one that was never used, and after 32767
// connections there is none. In turn, an ID comes back long after the browser is
// done with it. The ones of connections that are still open are left out.
func (m *mesh) apiChannel(pc *webrtc.PeerConnection) (dc *webrtc.DataChannel, err error) {
	ordered := true
	for range 1000 {
		id := uint16((m.streams.Add(1) - 1) % maxStreams * 2)
		dc, err = pc.CreateDataChannel("api", &webrtc.DataChannelInit{Ordered: &ordered, ID: &id})
		if err == nil {
			break
		}
	}
	return dc, err
}

// apiConn is a connection to the kube-apiserver. For one in some thousands of
// channels, Chrome tells the page "connecting" for good although the channel is
// open, and the page cannot send on it: the tab closes it (pipe in
// web/src/tabs.ts), and apiConn starts again on a new channel with what it has sent.
// Before the first answer, that is the first message of the TLS handshake.
type apiConn struct {
	open func() io.ReadWriteCloser // nil: no tab is there

	mu    sync.Mutex
	raw   io.ReadWriteCloser
	sent  []byte // until the first answer
	tries int    // how often it may start again, 0 after the first answer
}

// newAPIConn returns nil without a tab.
func newAPIConn(open func() io.ReadWriteCloser) io.ReadWriteCloser {
	raw := open()
	if raw == nil {
		return nil
	}
	return &apiConn{open: open, raw: raw, tries: 3}
}

func (c *apiConn) Read(p []byte) (int, error) {
	for {
		c.mu.Lock()
		raw := c.raw
		c.mu.Unlock()
		n, err := raw.Read(p)
		if n > 0 {
			c.mu.Lock()
			c.sent, c.tries = nil, 0
			c.mu.Unlock()
			return n, err
		}
		if err == nil || !c.again() {
			return n, err
		}
	}
}

// again moves the connection to a new channel, if there was a question and no
// answer yet.
func (c *apiConn) again() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.tries == 0 || len(c.sent) == 0 {
		return false
	}
	c.tries--
	c.raw.Close()
	raw := c.open()
	if raw == nil {
		c.tries = 0
		return false
	}
	c.raw = raw
	// An error here shows in the next Read too.
	dataChannelRW{raw}.Write(c.sent)
	return true
}

func (c *apiConn) Write(p []byte) (int, error) {
	c.mu.Lock()
	raw, waiting := c.raw, c.tries > 0
	if waiting {
		c.sent = slices.Concat(c.sent, p)
	}
	c.mu.Unlock()
	n, err := raw.Write(p)
	if waiting {
		// again sends it once more, or Read returns the error.
		return len(p), nil
	}
	return n, err
}

func (c *apiConn) Close() error {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.tries = 0
	return c.raw.Close()
}
