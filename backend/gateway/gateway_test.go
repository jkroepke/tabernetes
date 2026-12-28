package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/binary"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
)

const testToken = "a token for the tests"

type client struct {
	t  *testing.T
	ws *websocket.Conn
}

func start(t *testing.T, change func(*server)) string {
	t.Helper()
	s, err := newServer(testToken, nil, []string{"127.0.0.1"}, []string{"127.0.0.1:9"})
	if err != nil {
		t.Fatal(err)
	}
	s.maxStreams, s.clients = 4, make(chan struct{}, 1)
	if change != nil {
		change(s)
	}
	srv := httptest.NewServer(s)
	t.Cleanup(srv.Close)
	return srv.URL
}

func dial(t *testing.T, url, token, origin string) (*websocket.Conn, *http.Response, error) {
	t.Helper()
	return websocket.Dial(t.Context(), url, &websocket.DialOptions{
		HTTPHeader:   http.Header{"Origin": {origin}},
		Subprotocols: []string{protocol, tokenPrefix + base64.RawURLEncoding.EncodeToString([]byte(token))},
	})
}

func connect(t *testing.T, change func(*server)) *client {
	t.Helper()
	ws, _, err := dial(t, start(t, change), testToken, "http://localhost:1313")
	if err != nil {
		t.Fatal(err)
	}
	ws.SetReadLimit(1 << 20)
	t.Cleanup(func() { ws.CloseNow() })
	return &client{t, ws}
}

func (c *client) send(typ byte, id uint32, p ...byte) {
	c.t.Helper()
	if err := c.ws.Write(c.t.Context(), websocket.MessageBinary, append(binary.BigEndian.AppendUint32([]byte{typ}, id), p...)); err != nil {
		c.t.Fatal(err)
	}
}

func (c *client) open(id uint32, proto byte, to netip.AddrPort) {
	c.t.Helper()
	c.send(msgOpen, id, binary.BigEndian.AppendUint16(append([]byte{proto}, to.Addr().AsSlice()...), to.Port())...)
}

func (c *client) read() (typ byte, id uint32, p []byte) {
	c.t.Helper()
	ctx, cancel := context.WithTimeout(c.t.Context(), 5*time.Second)
	defer cancel()
	_, m, err := c.ws.Read(ctx)
	if err != nil {
		c.t.Fatal(err)
	}
	return m[0], binary.BigEndian.Uint32(m[1:]), m[header:]
}

func (c *client) want(typ byte, id uint32, p ...byte) {
	c.t.Helper()
	if gt, gid, gp := c.read(); gt != typ || gid != id || !bytes.Equal(gp, p) {
		c.t.Fatalf("got message %d of stream %d: %q, want %d of %d: %q", gt, gid, gp, typ, id, p)
	}
}

// listen serves one TCP connection.
func listen(t *testing.T, serve func(*net.TCPConn)) netip.AddrPort {
	t.Helper()
	l, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { l.Close() })
	go func() {
		if c, err := l.Accept(); err == nil {
			defer c.Close()
			serve(c.(*net.TCPConn))
		}
	}()
	return l.Addr().(*net.TCPAddr).AddrPort()
}

func closedPort(t *testing.T) netip.AddrPort {
	t.Helper()
	l, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	return l.Addr().(*net.TCPAddr).AddrPort()
}

func TestAccess(t *testing.T) {
	url := start(t, func(s *server) { s.clients = make(chan struct{}, 9) })
	lab := start(t, func(s *server) { s.origins = []string{"https://lab.example.com"} })
	for _, x := range []struct {
		url, token, origin string
		status             int
	}{
		{url, testToken, "http://localhost:1313", 101},
		{url, testToken, "http://127.0.0.1:8079", 101},
		{url, "wrong", "http://localhost:1313", 401},
		{url, "", "http://localhost:1313", 401},
		{url, testToken, "https://evil.example.com", 403},
		{url, testToken, "https://localhost.example.com", 403},
		{url, testToken, "null", 403},
		{lab, testToken, "https://lab.example.com", 101},
		{lab, testToken, "https://lab.example.com:8443", 403},
		{lab, testToken, "http://localhost:1313", 403},
	} {
		ws, r, err := dial(t, x.url, x.token, x.origin)
		if r == nil {
			t.Fatal(err)
		}
		if r.StatusCode != x.status {
			t.Errorf("token %q, origin %s: status %d, want %d", x.token, x.origin, r.StatusCode, x.status)
		}
		if ws != nil {
			ws.CloseNow()
		}
	}
}

func TestMaxClients(t *testing.T) {
	url := start(t, nil)
	ws, _, err := dial(t, url, testToken, "")
	if err != nil {
		t.Fatal(err)
	}
	defer ws.CloseNow()
	if _, r, _ := dial(t, url, testToken, ""); r == nil || r.StatusCode != http.StatusServiceUnavailable {
		t.Errorf("a second client got %v", r)
	}
}

func TestRules(t *testing.T) {
	r, err := newRules([]string{"192.168.1.5:5432", "10.1.0.0/16"}, []string{"10.1.2.0/24", "9.9.9.9:53"})
	if err != nil {
		t.Fatal(err)
	}
	r.until, r.own = time.Now().Add(time.Hour), map[netip.Addr]bool{netip.MustParseAddr("203.0.113.7"): true}
	for to, want := range map[string]bool{
		"1.1.1.1:443":        true,
		"1.1.1.1:0":          true, // ping
		"1.1.1.1:25":         false,
		"127.0.0.1:80":       false,
		"0.0.0.0:80":         false,
		"169.254.169.254:80": false,
		"172.17.0.1:22":      false,
		"100.100.100.100:80": false,
		"224.0.0.251:5353":   false,
		"255.255.255.255:67": false,
		"203.0.113.7:22":     false,
		"192.168.1.5:5432":   true,
		"192.168.1.5:22":     false,
		"192.168.1.6:5432":   false,
		"10.1.1.1:22":        true,
		"10.1.2.1:22":        false,
		"9.9.9.9:53":         false,
		"9.9.9.9:443":        true,
	} {
		if got := r.allows(netip.MustParseAddrPort(to)); got != want {
			t.Errorf("%s: %v, want %v", to, got, want)
		}
	}
	for _, s := range []string{"x", "1.2.3.4/33", "::/0", "1.2.3.4:0", "1.2.3.4:x"} {
		if _, err := parseRule(s); err == nil {
			t.Errorf("%q is no error", s)
		}
	}
}

func TestTCP(t *testing.T) {
	c := connect(t, nil)
	c.open(1, protoTCP, listen(t, func(conn *net.TCPConn) {
		b, _ := io.ReadAll(conn) // until the FIN of the client
		conn.Write(append([]byte("got "), b...))
	}))
	c.want(msgOpened, 1)
	c.send(msgData, 1, []byte("he")...)
	c.send(msgData, 1, []byte("llo")...)
	c.send(msgEnd, 1)
	c.want(msgData, 1, []byte("got hello")...)
	c.want(msgEnd, 1)

	c.open(2, protoTCP, closedPort(t))
	c.want(msgClose, 2, closeRefused)
	c.open(3, protoTCP, netip.MustParseAddrPort("10.0.0.1:80"))
	c.want(msgClose, 3, closeDenied)
	c.open(4, protoTCP, netip.MustParseAddrPort("127.0.0.1:9"))
	c.want(msgClose, 4, closeDenied)

	// the target resets the connection
	c.open(5, protoTCP, listen(t, func(conn *net.TCPConn) {
		conn.Read(make([]byte, 1)) // not before the gateway has the connection
		conn.SetLinger(0)
	}))
	c.want(msgOpened, 5)
	c.send(msgData, 5, 1)
	c.want(msgClose, 5, closeDone)

	// the client closes: the target sees it
	gone := make(chan error, 1)
	c.open(6, protoTCP, listen(t, func(conn *net.TCPConn) {
		_, err := conn.Read(make([]byte, 1))
		gone <- err
	}))
	c.want(msgOpened, 6)
	c.send(msgClose, 6)
	select {
	case err := <-gone:
		if err == nil {
			t.Error("the target read something")
		}
	case <-time.After(5 * time.Second):
		t.Error("the connection to the target is still open")
	}
}

func TestWindows(t *testing.T) {
	const size = 3*window + 12345
	c := connect(t, nil)
	c.open(1, protoTCP, listen(t, func(conn *net.TCPConn) { conn.Write(make([]byte, size)) }))
	c.want(msgOpened, 1)
	got := 0
	for got < window {
		_, _, p := c.read()
		got += len(p)
	}
	if got != window {
		t.Fatalf("%d bytes came without a window", got)
	}
	// nothing comes now, so the next message is the answer to this
	c.open(2, protoTCP, netip.MustParseAddrPort("10.0.0.1:80"))
	c.want(msgClose, 2, closeDenied)
	for typ := byte(msgData); typ != msgEnd; {
		c.send(msgWindow, 1, binary.BigEndian.AppendUint32(nil, window/2)...)
		for left := min(window/2, size-got); left > 0; {
			_, _, p := c.read()
			got += len(p)
			left -= len(p)
		}
		if got == size {
			typ, _, _ = c.read()
		}
	}

	// The other direction: the server tells how much the target has taken.
	sum := make(chan int64, 1)
	c.open(3, protoTCP, listen(t, func(conn *net.TCPConn) { n, _ := io.Copy(io.Discard, conn); sum <- n }))
	c.want(msgOpened, 3)
	credit, b := window, make([]byte, chunk)
	for sent := 0; sent < size; {
		n := min(len(b), size-sent)
		for credit < n {
			typ, _, p := c.read()
			if typ != msgWindow {
				t.Fatalf("message %d", typ)
			}
			credit += int(binary.BigEndian.Uint32(p))
		}
		c.send(msgData, 3, b[:n]...)
		sent += n
		credit -= n
	}
	c.send(msgEnd, 3)
	if n := <-sum; n != size {
		t.Errorf("the target got %d bytes of %d", n, size)
	}
}

func TestTooMuch(t *testing.T) {
	c := connect(t, nil)
	stop := make(chan struct{})
	defer close(stop)
	c.open(1, protoTCP, listen(t, func(*net.TCPConn) { <-stop })) // reads nothing
	c.want(msgOpened, 1)
	b := make([]byte, chunk)
	for range 200 { // more than two windows and the buffers of the kernel
		c.send(msgData, 1, b...)
	}
	for {
		typ, _, _ := c.read()
		if typ == msgClose {
			return
		}
	}
}

func TestMaxStreams(t *testing.T) {
	c := connect(t, nil)
	stop := make(chan struct{})
	defer close(stop)
	for i := range uint32(4) {
		c.open(i, protoTCP, listen(t, func(*net.TCPConn) { <-stop }))
		c.want(msgOpened, i)
	}
	c.open(9, protoTCP, closedPort(t))
	c.want(msgClose, 9, closeUnreachable)
}

func TestUDP(t *testing.T) {
	defer func(d time.Duration) { idleTimeout = d }(idleTimeout)
	idleTimeout = 300 * time.Millisecond
	l, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	go func() {
		b := make([]byte, 65535)
		for {
			n, from, err := l.ReadFromUDP(b)
			if err != nil {
				return
			}
			l.WriteToUDP(b[:n], from)
		}
	}()
	c := connect(t, nil)
	c.open(1, protoUDP, l.LocalAddr().(*net.UDPAddr).AddrPort())
	for _, d := range []string{"one", "", strings.Repeat("large", 13000)} {
		c.send(msgData, 1, []byte(d)...)
		c.want(msgData, 1, []byte(d)...)
	}
	c.want(msgClose, 1, closeDone) // idle

	c.open(2, protoUDP, closedPort(t))
	c.send(msgData, 2, 'x')
	c.want(msgClose, 2, closeRefused)
}

func TestPing(t *testing.T) {
	if _, err := newPing(nil, 0, netip.MustParseAddr("127.0.0.1")); err != nil {
		t.Skip(err)
	}
	c := connect(t, nil)
	c.open(1, protoICMP, netip.MustParseAddrPort("127.0.0.1:0"))
	for seq := range byte(3) {
		p := append([]byte{0, seq}, "0123456789"...)
		c.send(msgData, 1, p...)
		c.want(msgData, 1, p...)
	}
}

func TestDNS(t *testing.T) {
	query := append([]byte{0xab, 0xcd}, make([]byte, 20)...)
	udp, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	defer udp.Close()
	tcp, err := net.Listen("tcp4", udp.LocalAddr().String())
	if err != nil {
		t.Skip(err)
	}
	defer tcp.Close()
	go func() {
		b := make([]byte, 512)
		n, from, _ := udp.ReadFromUDP(b)
		udp.WriteToUDP(make([]byte, 20), from) // another ID
		udp.WriteToUDP(append(b[:n], "udp"...), from)
	}()
	go func() {
		conn, err := tcp.Accept()
		if err != nil {
			return
		}
		defer conn.Close()
		b := make([]byte, 2+len(query))
		io.ReadFull(conn, b)
		b[1] += 3
		conn.Write(append(b, "tcp"...))
	}()
	c := connect(t, func(s *server) { s.dns = udp.LocalAddr().String() })
	c.send(msgDNS, 1, append([]byte{protoUDP}, query...)...)
	c.want(msgDNS, 1, append(bytes.Clone(query), "udp"...)...)
	c.send(msgDNS, 2, append([]byte{protoTCP}, query...)...)
	c.want(msgDNS, 2, append(bytes.Clone(query), "tcp"...)...)
	c.send(msgDNS, 3, protoUDP, 1, 2, 3)
	c.want(msgDNS, 3)
}

func TestNameServer(t *testing.T) {
	for in, want := range map[string]string{"1.1.1.1": "1.1.1.1:53", "1.1.1.1:5353": "1.1.1.1:5353", "::1": "[::1]:53", "dns.example": ""} {
		if got, err := nameServer(in); got != want || (err != nil) != (want == "") {
			t.Errorf("%s: %q, %v", in, got, err)
		}
	}
}
