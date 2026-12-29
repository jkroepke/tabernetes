package main

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"strings"
	"testing"
	"time"

	"github.com/pion/webrtc/v4"
)

// A tab that lost its connection offers it again: the agent goes on with it, and with its data channels. Another
// tab gets a connection of its own.
func TestRestart(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	m, err := newMesh(ctx, cancel, offerToken{Key: "k"}, "", "")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { cancel(); m.close() })
	answer := m.answerRelay(ctx)

	// connect offers tab, again with restart. It returns the certificate of the answer.
	connect := func(tab *webrtc.PeerConnection, restart bool) string {
		t.Helper()
		offer, err := tab.CreateOffer(&webrtc.OfferOptions{ICERestart: restart})
		if err != nil {
			t.Fatal(err)
		}
		gathered := webrtc.GatheringCompletePromise(tab)
		if err := tab.SetLocalDescription(offer); err != nil {
			t.Fatal(err)
		}
		<-gathered
		sdp, err := answer(tab.LocalDescription().SDP)
		if err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(sdp, "a=candidate") {
			t.Fatal("the answer has no addresses")
		}
		if err := tab.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: sdp}); err != nil {
			t.Fatal(err)
		}
		return fingerprint(sdp)
	}
	newTab := func() (*webrtc.PeerConnection, chan string) {
		tab, err := webrtc.NewPeerConnection(webrtc.Configuration{})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { tab.Close() })
		if _, err := tab.CreateDataChannel("ctl", nil); err != nil {
			t.Fatal(err)
		}
		got := make(chan string, 100)
		tab.OnDataChannel(func(dc *webrtc.DataChannel) {
			dc.OnMessage(func(msg webrtc.DataChannelMessage) { got <- string(msg.Data) })
		})
		return tab, got
	}
	wait := func(n int) {
		t.Helper()
		for end := time.Now().Add(20 * time.Second); len(m.connected()) != n; time.Sleep(10 * time.Millisecond) {
			if time.Now().After(end) {
				t.Fatalf("%d of %d connections", len(m.connected()), n)
			}
		}
	}

	tab, got := newTab()
	first := connect(tab, false)
	wait(1)
	dc, err := m.apiChannel(m.connected()[0])
	if err != nil {
		t.Fatal(err)
	}
	opened := make(chan io.Writer, 1)
	dc.OnOpen(func() {
		raw, err := dc.Detach()
		if err != nil {
			t.Error(err)
		}
		opened <- dataChannelRW{raw}
	})
	w := <-opened
	for i := range 5 {
		if i > 0 {
			if f := connect(tab, true); f != first {
				t.Fatal("the agent made a new connection for one that it has")
			}
		}
		text := fmt.Sprintf("round %d ", i) + string(bytes.Repeat([]byte("x"), 1000))
		if _, err := io.WriteString(w, text); err != nil {
			t.Fatal(err)
		}
		select {
		case s := <-got:
			if s != text {
				t.Fatalf("got %.20q, want %.20q", s, text)
			}
		case <-time.After(20 * time.Second):
			t.Fatalf("round %d: nothing came", i)
		}
	}
	wait(1)

	other, _ := newTab()
	if connect(other, false) == first {
		t.Error("another tab got the same connection")
	}
	wait(2)
}
