// Package turn is a TURN server for the connections between browsers, and to the nodes of join: where no
// direct way between two of them exists, the data goes through this server. It is encrypted from end to end
// (DTLS), so the server cannot read it.
//
// It is no open relay. A login comes from the backend, for a few minutes and only for its pages, but a
// program can get one too. So the server passes on only what WebRTC sends, and only to somebody who
// takes part in it (conn).
package turn

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"maps"
	"net"
	"net/http"
	"net/netip"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/pion/logging"
	"github.com/pion/turn/v5"
)

const (
	realm = "tabernetes"
	// A login is for new connections. One that is up goes on with it.
	loginLife = 10 * time.Minute
	// A connection of a page makes one allocation for each transport and each network of its computer.
	maxPerLogin = 8
	maxPerIP    = 32
)

// Config says how a Server is reached, and what it passes on.
type Config struct {
	Listen           string     // the address for UDP and TCP
	IP               netip.Addr // the public address of this server, which the other side sends to
	Host             string     // the name of this server for the pages; empty: the one that they use for the backend
	MinPort, MaxPort uint16     // one UDP port for each allocation
	Rate             int        // bytes per second for each allocation and direction
	Allows           func(netip.AddrPort) bool
}

// Server is a running TURN server. As an http.Handler it gives the pages their logins.
type Server struct {
	cfg    Config
	port   string
	secret []byte
	turn   *turn.Server
	ports  *generator

	mu            sync.Mutex
	logins, addrs map[string]int // allocations
	clients       map[string]*source
}

// ParsePorts reads a range of ports, "49160-49259".
func ParsePorts(s string) (lowest, highest uint16, err error) {
	a, b, ok := strings.Cut(s, "-")
	from, err1 := strconv.ParseUint(a, 10, 16)
	to, err2 := strconv.ParseUint(b, 10, 16)
	if !ok || err1 != nil || err2 != nil || from < 1024 || to < from || to == 65535 {
		return 0, 0, fmt.Errorf("%q: want a range of ports from 1024 to 65534, such as 49160-49259", s)
	}
	return uint16(from), uint16(to), nil
}

// Start listens. The key of the logins is new each time: with the server, all connections end anyway.
func Start(cfg Config) (*Server, error) {
	if !cfg.IP.Is4() || cfg.IP.IsUnspecified() {
		return nil, errors.New("want the public IPv4 address of this server")
	}
	udp, err := net.ListenPacket("udp4", cfg.Listen)
	if err != nil {
		return nil, err
	}
	tcp, err := net.Listen("tcp4", udp.LocalAddr().String())
	if err != nil {
		udp.Close()
		return nil, err
	}
	s := &Server{cfg: cfg, secret: []byte(rand.Text()), logins: map[string]int{}, addrs: map[string]int{}, clients: map[string]*source{}}
	_, s.port, _ = net.SplitHostPort(udp.LocalAddr().String())
	s.ports = &generator{RelayAddressGeneratorPortRange: turn.RelayAddressGeneratorPortRange{
		RelayAddress: cfg.IP.AsSlice(), Address: "0.0.0.0", MinPort: cfg.MinPort, MaxPort: cfg.MaxPort, MaxRetries: 50,
	}, cfg: &s.cfg, conns: map[uint16]*conn{}}
	logs := logging.NewDefaultLoggerFactory()
	logs.DefaultLogLevel = logging.LogLevelDisabled // it logs every wrong login as an error
	s.turn, err = turn.NewServer(turn.ServerConfig{
		Realm:             realm,
		LoggerFactory:     logs,
		AuthHandler:       s.auth,
		QuotaHandler:      s.quota,
		EventHandler:      turn.EventHandler{OnAllocationCreated: s.created, OnAllocationDeleted: s.deleted},
		PacketConnConfigs: []turn.PacketConnConfig{{PacketConn: udp, RelayAddressGenerator: s.ports, PermissionHandler: s.permit}},
		ListenerConfigs:   []turn.ListenerConfig{{Listener: tcp, RelayAddressGenerator: s.ports, PermissionHandler: s.permit}},
	})
	if err != nil {
		udp.Close()
		tcp.Close()
		return nil, err
	}
	return s, nil
}

// Close ends the server and all connections through it.
func (s *Server) Close() error { return s.turn.Close() }

// iceServer is an RTCIceServer of a browser.
type iceServer struct {
	URLs       []string `json:"urls"`
	Username   string   `json:"username"`
	Credential string   `json:"credential"`
}

// ServeHTTP answers with the ICE servers for a page. A nil Server has none, so that a page need not know
// whether the backend has one.
func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	servers := []iceServer{}
	if s != nil {
		host := s.cfg.Host
		if host == "" {
			host = r.Host
			if h, _, err := net.SplitHostPort(host); err == nil {
				host = h
			}
		}
		user := strconv.FormatInt(time.Now().Add(loginLife).Unix(), 10) + ":" + rand.Text()
		at := "turn:" + net.JoinHostPort(strings.Trim(host, "[]"), s.port)
		servers = append(servers, iceServer{URLs: []string{at + "?transport=udp", at + "?transport=tcp"}, Username: user, Credential: s.password(user)})
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	_ = json.NewEncoder(w).Encode(map[string]any{"iceServers": servers})
}

func (s *Server) password(user string) string {
	m := hmac.New(sha256.New, s.secret)
	m.Write([]byte(user))
	return base64.RawURLEncoding.EncodeToString(m.Sum(nil))
}

// auth checks the login of each request. A connection outlives its login, or it would break after some minutes.
func (s *Server) auth(r *turn.RequestAttributes) (string, []byte, bool) {
	until, _, _ := strings.Cut(r.Username, ":")
	t, err := strconv.ParseInt(until, 10, 64)
	if err != nil {
		return "", nil, false
	}
	if time.Now().Unix() > t {
		s.mu.Lock()
		up := s.logins[r.Username] > 0
		s.mu.Unlock()
		if !up {
			return "", nil, false
		}
	}
	return r.Username, turn.GenerateAuthKey(r.Username, r.Realm, s.password(r.Username)), true
}

func ipOf(a net.Addr) string {
	host, _, _ := net.SplitHostPort(a.String())
	return host
}

func (s *Server) quota(user, _ string, from net.Addr) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.logins[user] < maxPerLogin && s.addrs[ipOf(from)] < maxPerIP
}

func (s *Server) created(from, _ net.Addr, protocol, user, _ string, relay net.Addr, _ int) {
	slog.Debug("turn: connected", "client", from, "protocol", protocol, "relay", relay)
	s.count(user, from, 1)
	s.ports.belongs(relay, s.clientAt(ipOf(from)))
}

// clientAt keeps a client for a moment after its last allocation, or a new one would have a full bucket.
func (s *Server) clientAt(ip string) *source {
	s.mu.Lock()
	defer s.mu.Unlock()
	maps.DeleteFunc(s.clients, func(at string, c *source) bool { return at != ip && s.addrs[at] == 0 && c.full() })
	c := s.clients[ip]
	if c == nil {
		c = &source{checks: bucket{rate: clientCheckRate, most: clientCheckRate}}
		s.clients[ip] = c
	}
	return c
}

func (s *Server) deleted(from, _ net.Addr, protocol, user, _ string) {
	slog.Debug("turn: disconnected", "client", from, "protocol", protocol)
	s.count(user, from, -1)
}

func (s *Server) count(user string, from net.Addr, n int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	add(s.logins, user, n)
	add(s.addrs, ipOf(from), n)
}

func add(m map[string]int, key string, n int) {
	if m[key] += n; m[key] <= 0 {
		delete(m, key)
	}
}

// permit decides which addresses a client may name. conn looks at the ports.
func (s *Server) permit(_ net.Addr, peer net.IP) bool {
	ip, ok := netip.AddrFromSlice(peer)
	ip = ip.Unmap()
	return ok && (ip == s.cfg.IP || s.cfg.Allows(netip.AddrPortFrom(ip, 0)))
}
