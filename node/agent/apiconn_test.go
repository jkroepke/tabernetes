package main

import (
	"bytes"
	"context"
	"io"
	"net"
	"testing"
	"time"

	"github.com/pion/webrtc/v4"
)

// testTab connects a mesh with a peer that plays the tab: api gets the channels
// that the agent opens, by their number.
func testTab(t *testing.T, api func(n int, dc *webrtc.DataChannel)) *mesh {
	t.Helper()
	ctx, cancel := context.WithCancel(t.Context())
	m, err := newMesh(ctx, cancel, offerToken{}, "", "")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { cancel(); m.close() })
	tab, err := webrtc.NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { tab.Close() })
	if _, err := tab.CreateDataChannel("ctl", nil); err != nil {
		t.Fatal(err)
	}
	n := 0
	tab.OnDataChannel(func(dc *webrtc.DataChannel) { n++; api(n, dc) })
	offer, err := tab.CreateOffer(nil)
	if err != nil {
		t.Fatal(err)
	}
	gathered := webrtc.GatheringCompletePromise(tab)
	if err := tab.SetLocalDescription(offer); err != nil {
		t.Fatal(err)
	}
	<-gathered
	pc, err := m.newPeer()
	if err != nil {
		t.Fatal(err)
	}
	connected := make(chan struct{})
	m.add(pc, func() { close(connected) })
	sdp, err := answerOffer(ctx, pc, tab.LocalDescription().SDP)
	if err != nil {
		t.Fatal(err)
	}
	if err := tab.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: sdp}); err != nil {
		t.Fatal(err)
	}
	select {
	case <-connected:
	case <-time.After(20 * time.Second):
		t.Fatal("no connection")
	}
	return m
}

func echo(dc *webrtc.DataChannel) {
	dc.OnMessage(func(msg webrtc.DataChannelMessage) { dc.Send(msg.Data) })
}

// talk sends text and wants it back.
func talk(c io.ReadWriter, text []byte) error {
	if _, err := c.Write(text); err != nil {
		return err
	}
	got := make([]byte, len(text))
	if _, err := io.ReadFull(c, got); err != nil {
		return err
	}
	if !bytes.Equal(got, text) {
		return io.ErrUnexpectedEOF
	}
	return nil
}

func dialAPI(t *testing.T, m *mesh) net.Conn {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	go m.serve(m.ctx, l)
	c, err := net.Dial("tcp", l.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { c.Close() })
	c.SetDeadline(time.Now().Add(20 * time.Second))
	return c
}

func TestAPIConnStartsAgain(t *testing.T) {
	channels := make(chan int, 10)
	m := testTab(t, func(n int, dc *webrtc.DataChannel) {
		channels <- n
		if n <= 2 {
			dc.OnMessage(func(webrtc.DataChannelMessage) { dc.Close() })
			return
		}
		echo(dc)
	})
	c := dialAPI(t, m)
	// more than one message of a channel
	if err := talk(c, bytes.Repeat([]byte("hello "), 5000)); err != nil {
		t.Fatal(err)
	}
	if err := talk(c, []byte("more")); err != nil {
		t.Fatal(err)
	}
	if len(channels) != 3 {
		t.Errorf("%d channels, want 3", len(channels))
	}
}

func TestAPIConnEnds(t *testing.T) {
	channels := make(chan int, 10)
	m := testTab(t, func(n int, dc *webrtc.DataChannel) {
		channels <- n
		answers := 0
		dc.OnMessage(func(msg webrtc.DataChannelMessage) {
			if answers++; answers > 1 {
				dc.Close()
				return
			}
			dc.Send(msg.Data)
		})
	})
	c := dialAPI(t, m)
	if err := talk(c, []byte("one")); err != nil {
		t.Fatal(err)
	}
	if err := talk(c, []byte("two")); err != io.EOF {
		t.Errorf("after an answer: %v, want EOF", err)
	}
	if len(channels) != 1 {
		t.Errorf("%d channels, want 1", len(channels))
	}
}

func TestAPIChannelIDs(t *testing.T) {
	m := testTab(t, func(_ int, dc *webrtc.DataChannel) { echo(dc) })
	// the first two stay open when their turn comes again
	var open []io.ReadWriteCloser
	for range 2 {
		c := newAPIConn(m.openAPI)
		if c == nil {
			t.Fatal("no channel")
		}
		open = append(open, c)
	}
	m.streams.Store(maxStreams - 2)
	for i := range 6 {
		c := newAPIConn(m.openAPI)
		if c == nil {
			t.Fatalf("no channel %d", i)
		}
		if err := talk(c, []byte("hello")); err != nil {
			t.Fatalf("channel %d: %v", i, err)
		}
		c.Close()
	}
	for _, c := range open {
		if err := talk(c, []byte("still there")); err != nil {
			t.Error(err)
		}
	}
	if n := m.streams.Load(); n != maxStreams+6 {
		t.Errorf("%d streams, want %d: two were taken", n, maxStreams+6)
	}
}
