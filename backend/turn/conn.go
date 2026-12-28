package turn

import (
	"encoding/binary"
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
}

func (g *generator) AllocatePacketConn(c turn.AllocateListenerConfig) (net.PacketConn, net.Addr, error) {
	c.RequestedPort = 0 // only ports of the range
	p, addr, err := g.RelayAddressGeneratorPortRange.AllocatePacketConn(c)
	if err != nil {
		return nil, nil, err
	}
	return &conn{PacketConn: p, cfg: g.cfg, peers: map[netip.AddrPort]bool{}, out: bucket{rate: g.cfg.Rate}, in: bucket{rate: g.cfg.Rate}}, addr, nil
}

// AllocateListener: TCP to the other side is nothing that a browser asks for.
func (*generator) AllocateListener(turn.AllocateListenerConfig) (net.Listener, net.Addr, error) {
	return nil, nil, net.ErrClosed
}

func (*generator) AllocateConn(turn.AllocateConnConfig) (net.Conn, error) { return nil, net.ErrClosed }

const maxPeers = 64

// conn is the UDP port of an allocation. It drops what is not WebRTC: a client can send STUN to ask whether somebody is there,
// and DTLS only to who has sent STUN itself. So nobody reaches a DNS or a game server through it. What is
// dropped looks like a lost packet.
type conn struct {
	net.PacketConn
	cfg *Config

	mu      sync.Mutex
	peers   map[netip.AddrPort]bool // who has sent STUN
	out, in bucket
}

func isSTUN(p []byte) bool {
	return len(p) >= 20 && p[0] < 4 && binary.BigEndian.Uint32(p[4:]) == 0x2112A442
}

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
	c.mu.Lock()
	pass := (isSTUN(p) || isDTLS(p) && c.peers[to]) && c.out.take(len(p))
	c.mu.Unlock()
	if !pass || !own && (to.Port() < 1024 || !c.cfg.Allows(to)) {
		return len(p), nil
	}
	if own {
		// Both sides are here. Many networks do not lead from a computer to its own public address.
		to = netip.AddrPortFrom(netip.AddrFrom4([4]byte{127, 0, 0, 1}), to.Port())
	}
	return c.PacketConn.WriteTo(p, net.UDPAddrFromAddrPort(to))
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
		if isSTUN(p[:n]) && len(c.peers) < maxPeers {
			c.peers[from] = true
		}
		pass := c.in.take(n)
		c.mu.Unlock()
		if pass {
			return n, net.UDPAddrFromAddrPort(from), nil
		}
	}
}

// bucket allows rate bytes per second, and a quarter of a second of it at once.
type bucket struct {
	rate int
	left float64
	last time.Time
}

func (b *bucket) take(n int) bool {
	now := time.Now()
	b.left = min(float64(b.rate)/4, b.left+now.Sub(b.last).Seconds()*float64(b.rate))
	b.last = now
	if b.left < float64(n) {
		return false
	}
	b.left -= float64(n)
	return true
}
