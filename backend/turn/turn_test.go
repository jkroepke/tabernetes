package turn

import (
	"encoding/json"
	"net"
	"net/http/httptest"
	"net/netip"
	"strings"
	"testing"
	"time"

	"github.com/pion/turn/v5"
)

func start(t *testing.T, rate int) *Server {
	t.Helper()
	s, err := Start(Config{Listen: "127.0.0.1:0", IP: netip.MustParseAddr("203.0.113.7"), MinPort: 42000, MaxPort: 42099, Rate: rate,
		Allows: func(a netip.AddrPort) bool { return a.Addr().IsLoopback() }})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.Close() })
	return s
}

func login(t *testing.T, s *Server) iceServer {
	t.Helper()
	w := httptest.NewRecorder()
	s.ServeHTTP(w, httptest.NewRequest("GET", "https://backend.example.com/turn", nil))
	var out struct{ IceServers []iceServer }
	if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil || len(out.IceServers) != 1 {
		t.Fatal(w.Body, err)
	}
	return out.IceServers[0]
}

func client(t *testing.T, s *Server, l iceServer) *turn.Client {
	t.Helper()
	own, err := net.ListenPacket("udp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	at := "127.0.0.1:" + s.port
	c, err := turn.NewClient(&turn.ClientConfig{STUNServerAddr: at, TURNServerAddr: at, Conn: own, Username: l.Username, Password: l.Credential, Realm: realm, RTO: 50 * time.Millisecond})
	if err != nil {
		t.Fatal(err)
	}
	if err := c.Listen(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { c.Close(); own.Close() })
	return c
}

func allocate(t *testing.T, s *Server) net.PacketConn {
	t.Helper()
	p, err := client(t, s, login(t, s)).Allocate()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { p.Close() })
	return p
}

var (
	stunPacket = append([]byte{0, 1, 0, 0, 0x21, 0x12, 0xa4, 0x42}, make([]byte, 12)...)
	dtlsPacket = append([]byte{22, 254, 253}, make([]byte, 40)...)
)

// gets returns the packet that p gets, "" for none.
func gets(t *testing.T, p net.PacketConn) (string, net.Addr) {
	t.Helper()
	_ = p.SetReadDeadline(time.Now().Add(300 * time.Millisecond))
	b := make([]byte, 1500)
	n, from, err := p.ReadFrom(b)
	if err != nil {
		return "", nil
	}
	return string(b[:n]), from
}

func send(t *testing.T, p net.PacketConn, b []byte, to net.Addr) {
	t.Helper()
	if _, err := p.WriteTo(b, to); err != nil {
		t.Fatal(err)
	}
}

func TestBothSidesHere(t *testing.T) {
	s := start(t, 1e6)
	a, b := allocate(t, s), allocate(t, s)
	if ip := a.LocalAddr().(*net.UDPAddr); ip.IP.String() != "203.0.113.7" || ip.Port < 42000 || ip.Port > 42099 {
		t.Error(ip)
	}
	// each side has to let the other one in first
	send(t, a, stunPacket, b.LocalAddr())
	send(t, b, stunPacket, a.LocalAddr())
	if got, from := gets(t, a); got != string(stunPacket) || from.String() != b.LocalAddr().String() {
		t.Errorf("%q from %v", got, from)
	}
	send(t, a, stunPacket, b.LocalAddr())
	if got, _ := gets(t, b); got != string(stunPacket) {
		t.Errorf("%q", got)
	}
	send(t, a, dtlsPacket, b.LocalAddr())
	got, _ := gets(t, b)
	for got == string(stunPacket) { // the first one came through if b was quick to let a in
		got, _ = gets(t, b)
	}
	if got != string(dtlsPacket) {
		t.Errorf("%q", got)
	}
}

func TestOnlyWebRTC(t *testing.T) {
	s := start(t, 1e6)
	a := allocate(t, s)
	peer, err := net.ListenPacket("udp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer peer.Close()
	send(t, a, []byte("a question for a name server"), peer.LocalAddr())
	send(t, a, dtlsPacket, peer.LocalAddr())
	if got, _ := gets(t, peer); got != "" {
		t.Errorf("before the other side has sent STUN: %q", got)
	}
	send(t, a, stunPacket, peer.LocalAddr())
	got, relay := gets(t, peer)
	if got != string(stunPacket) {
		t.Fatalf("STUN: %q", got)
	}
	send(t, peer, stunPacket, relay)
	if got, _ := gets(t, a); got != string(stunPacket) {
		t.Fatalf("the answer: %q", got)
	}
	send(t, a, []byte("a question for a name server"), peer.LocalAddr())
	send(t, a, dtlsPacket, peer.LocalAddr())
	if got, _ := gets(t, peer); got != string(dtlsPacket) {
		t.Errorf("DTLS: %q", got)
	}
	// a private address
	if _, err := a.WriteTo(stunPacket, &net.UDPAddr{IP: net.IPv4(10, 0, 0, 1), Port: 5000}); err == nil {
		t.Error("a private address is allowed")
	}
}

func TestLogins(t *testing.T) {
	s := start(t, 1e6)
	l := login(t, s)
	if len(l.URLs) != 2 || l.URLs[0] != "turn:backend.example.com:"+s.port+"?transport=udp" {
		t.Error(l.URLs)
	}
	wrong := l
	wrong.Credential = "x"
	if _, err := client(t, s, wrong).Allocate(); err == nil {
		t.Error("a wrong password")
	}
	old := iceServer{Username: "1000000000:x", Credential: s.password("1000000000:x")}
	if _, err := client(t, s, old).Allocate(); err == nil {
		t.Error("an old login")
	}
	// but a connection that is up goes on
	s.count(old.Username, &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)}, 1)
	if _, _, ok := s.auth(&turn.RequestAttributes{Username: old.Username, Realm: realm}); !ok {
		t.Error("the old login of a connection")
	}
	for i := range maxPerLogin {
		if _, err := client(t, s, l).Allocate(); err != nil {
			t.Fatal(i, err)
		}
	}
	if _, err := client(t, s, l).Allocate(); err == nil || !strings.Contains(err.Error(), "486") {
		t.Error("too many for a login:", err)
	}
}

func TestRate(t *testing.T) {
	b, sent := bucket{rate: 100_000}, 0
	for end := time.Now().Add(200 * time.Millisecond); time.Now().Before(end); time.Sleep(time.Millisecond) {
		for b.take(1000) {
			sent += 1000
		}
	}
	if sent < 40_000 || sent > 60_000 { // 25000 at once and 20000 later
		t.Error(sent)
	}
}

func TestNone(t *testing.T) {
	w := httptest.NewRecorder()
	(*Server)(nil).ServeHTTP(w, httptest.NewRequest("GET", "/turn", nil))
	if got := strings.TrimSpace(w.Body.String()); got != `{"iceServers":[]}` {
		t.Error(got)
	}
	for _, bad := range []string{"", "5000", "80-90", "50000-49000", "50000-65535"} {
		if _, _, err := ParsePorts(bad); err == nil {
			t.Errorf("%q is a range", bad)
		}
	}
}

func TestTCP(t *testing.T) {
	s := start(t, 1e6)
	l := login(t, s)
	at := "127.0.0.1:" + s.port
	tcp, err := net.Dial("tcp", at)
	if err != nil {
		t.Fatal(err)
	}
	c, err := turn.NewClient(&turn.ClientConfig{STUNServerAddr: at, TURNServerAddr: at, Conn: turn.NewSTUNConn(tcp), Username: l.Username, Password: l.Credential, Realm: realm})
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	if err := c.Listen(); err != nil {
		t.Fatal(err)
	}
	a, err := c.Allocate()
	if err != nil {
		t.Fatal(err)
	}
	b := allocate(t, s)
	send(t, a, stunPacket, b.LocalAddr())
	send(t, b, stunPacket, a.LocalAddr())
	if got, _ := gets(t, a); got != string(stunPacket) {
		t.Errorf("%q", got)
	}
}
