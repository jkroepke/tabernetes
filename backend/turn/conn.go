package turn

import (
	"encoding/binary"
	"maps"
	"net"
	"net/netip"
	"sync"
	"time"

	"github.com/pion/turn/v5"
)

// generator opens the UDP port of an allocation.
type generator struct {
	turn.RelayAddressGeneratorPortRange
	cfg *Config

	mu    sync.Mutex
	conns map[uint16]*conn // by their port
}

func (g *generator) AllocatePacketConn(c turn.AllocateListenerConfig) (net.PacketConn, net.Addr, error) {
	c.RequestedPort = 0 // only ports of the range
	p, addr, err := g.RelayAddressGeneratorPortRange.AllocatePacketConn(c)
	if err != nil {
		return nil, nil, err
	}
	port := addr.(*net.UDPAddr).AddrPort().Port()
	o := &conn{
		PacketConn: p, cfg: g.cfg, peers: map[netip.AddrPort]time.Time{},
		out: bucket{rate: g.cfg.Rate, most: g.cfg.Rate / 4}, in: bucket{rate: g.cfg.Rate, most: g.cfg.Rate / 4},
		checks: bucket{rate: checkRate, most: checkRate},
	}
	o.closed = func() {
		g.mu.Lock()
		defer g.mu.Unlock()
		if g.conns[port] == o {
			delete(g.conns, port)
		}
	}
	g.mu.Lock()
	g.conns[port] = o
	g.mu.Unlock()
	return o, addr, nil
}

// belongs says whose allocation a port is: the library tells it only after it has opened the port.
func (g *generator) belongs(relay net.Addr, to *source) {
	u, ok := relay.(*net.UDPAddr)
	if !ok {
		return
	}
	g.mu.Lock()
	c := g.conns[u.AddrPort().Port()]
	g.mu.Unlock()
	if c != nil {
		c.mu.Lock()
		c.client = to
		c.mu.Unlock()
	}
}

// AllocateListener: TCP to the other side is nothing that a browser asks for.
func (*generator) AllocateListener(turn.AllocateListenerConfig) (net.Listener, net.Addr, error) {
	return nil, nil, net.ErrClosed
}

func (*generator) AllocateConn(turn.AllocateConnConfig) (net.Conn, error) { return nil, net.ErrClosed }

const (
	maxPeers = 64
	// Who takes part in a connection sends STUN every few seconds. RFC 7675 has this time too.
	peerLife = 30 * time.Second
	// What goes to somebody who has not asked for it, in bytes per second. A browser sends up to 20 checks
	// per second, of 100 to 150 bytes.
	checkRate       = 4000
	clientCheckRate = 8000
	maxCheck        = 300
)

// conn is the UDP port of an allocation. It drops what is not WebRTC: a client can send STUN to ask whether somebody is there,
// and DTLS only to who asks the same with STUN. So nobody reaches a DNS or a game server through it. Until the other
// side has asked, it gets a few small packets per second, so nobody can flood it. What is dropped looks like a lost packet.
type conn struct {
	net.PacketConn
	cfg *Config

	closed func()

	mu      sync.Mutex
	client  *source
	peers   map[netip.AddrPort]time.Time // who has sent a request of STUN, and when the last packet came
	out, in bucket
	checks  bucket // of out, what goes to others than peers
}

func (c *conn) Close() error {
	c.closed()
	return c.PacketConn.Close()
}

func isSTUN(p []byte) bool {
	return len(p) >= 20 && p[0] < 4 && binary.BigEndian.Uint32(p[4:]) == 0x2112A442 && int(binary.BigEndian.Uint16(p[2:])) == len(p)-20
}

// isRequest: both sides of WebRTC send these. A STUN server only answers, so it is no peer.
func isRequest(p []byte) bool { return isSTUN(p) && p[0] == 0 && p[1] == 1 }

// isDTLS: RFC 7983 has the first bytes of what shares a port in WebRTC.
func isDTLS(p []byte) bool { return len(p) >= 13 && p[0] >= 20 && p[0] <= 63 }

func (c *conn) isRelay(port uint16) bool { return port >= c.cfg.MinPort && port <= c.cfg.MaxPort }

func (c *conn) WriteTo(p []byte, addr net.Addr) (int, error) {
	u, ok := addr.(*net.UDPAddr)
	if !ok {
		return 0, net.InvalidAddrError("no UDP address")
	}
	to := netip.AddrPortFrom(u.AddrPort().Addr().Unmap(), u.AddrPort().Port())
	own := to.Addr() == c.cfg.IP && c.isRelay(to.Port())
	if !own && (to.Port() < 1024 || !c.cfg.Allows(to)) || !c.pass(p, to, own) {
		return len(p), nil
	}
	if own {
		// Both sides are here. Many networks do not lead from a computer to its own public address.
		to = netip.AddrPortFrom(netip.AddrFrom4([4]byte{127, 0, 0, 1}), to.Port())
	}
	return c.PacketConn.WriteTo(p, net.UDPAddrFromAddrPort(to))
}

// pass decides about a packet of the client.
func (c *conn) pass(p []byte, to netip.AddrPort, own bool) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	switch peer := time.Since(c.peers[to]) < peerLife; {
	case peer && (isSTUN(p) || isDTLS(p)), own && isSTUN(p): // a port of this server is no stranger
	case !isSTUN(p) || len(p) > maxCheck || c.client == nil || !c.checks.take(len(p)) || !c.client.take(len(p)):
		return false
	}
	return c.out.take(len(p))
}

// heard remembers who takes part in the connection.
func (c *conn) heard(p []byte, from netip.AddrPort) {
	now := time.Now()
	last, known := c.peers[from]
	if (!known || now.Sub(last) >= peerLife) && !isRequest(p) {
		return
	}
	if !known && len(c.peers) >= maxPeers {
		maps.DeleteFunc(c.peers, func(_ netip.AddrPort, t time.Time) bool { return now.Sub(t) >= peerLife })
		if len(c.peers) >= maxPeers {
			return
		}
	}
	c.peers[from] = now
}

func (c *conn) ReadFrom(p []byte) (int, net.Addr, error) {
	for {
		n, addr, err := c.PacketConn.ReadFrom(p)
		if err != nil {
			return n, addr, err
		}
		u, ok := addr.(*net.UDPAddr)
		if !ok {
			continue
		}
		from := netip.AddrPortFrom(u.AddrPort().Addr().Unmap(), u.AddrPort().Port())
		if from.Addr().IsLoopback() && c.isRelay(from.Port()) {
			from = netip.AddrPortFrom(c.cfg.IP, from.Port())
		}
		c.mu.Lock()
		c.heard(p[:n], from)
		pass := c.in.take(n)
		c.mu.Unlock()
		if pass {
			return n, net.UDPAddrFromAddrPort(from), nil
		}
	}
}

// source is the address of a client that has allocations: the checks of all of them count together.
type source struct {
	mu     sync.Mutex
	checks bucket
}

func (c *source) take(n int) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.checks.take(n)
}

// full tells whether the client can be forgotten: a new one may send as much.
func (c *source) full() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return time.Since(c.checks.last) > time.Second
}

// bucket allows rate bytes per second, and most at once.
type bucket struct {
	rate int
	most int
	left float64
	last time.Time
}

func (b *bucket) take(n int) bool {
	now := time.Now()
	b.left = min(float64(b.most), b.left+now.Sub(b.last).Seconds()*float64(b.rate))
	b.last = now
	if b.left < float64(n) {
		return false
	}
	b.left -= float64(n)
	return true
}
