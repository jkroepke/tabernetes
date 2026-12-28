package gateway

import (
	"encoding/binary"
	"errors"
	"math/rand/v2"
	"net"
	"net/netip"
	"os"
	"runtime"
	"sync/atomic"
	"syscall"
	"time"

	"golang.org/x/net/icmp"
	"golang.org/x/net/ipv4"
)

// packetConn exchanges the payloads of a UDP flow or a ping with one address.
type packetConn interface {
	// Read returns 0 bytes for a packet that is not for the client.
	Read(b []byte) (int, error)
	Write(b []byte) (int, error)
	SetReadDeadline(t time.Time) error
	Close() error
}

// packetStream is a UDP flow or a ping. It ends when nothing came or went for idleTimeout.
type packetStream struct {
	c    *session
	id   uint32
	conn packetConn
	used atomic.Int64 // when the client sent the last packet, in ns
}

func newUDP(c *session, id uint32, to netip.AddrPort) (stream, error) {
	conn, err := net.DialUDP("udp4", nil, net.UDPAddrFromAddrPort(to))
	if err != nil {
		return nil, err
	}
	return &packetStream{c: c, id: id, conn: conn}, nil
}

// CanPing returns why this server has no pings for the pods, or nil.
func CanPing() error {
	p, err := newPing(nil, 0, netip.IPv4Unspecified())
	if err == nil {
		p.close()
	}
	return err
}

func newPing(c *session, id uint32, to netip.Addr) (stream, error) {
	p := &pingConn{id: rand.IntN(1 << 16)}
	var err error
	// Linux and macOS let everybody ping this way. Linux does it for the groups of
	// net.ipv4.ping_group_range, which Docker sets to all.
	if p.conn, err = icmp.ListenPacket("udp4", "0.0.0.0"); err == nil {
		p.to = &net.UDPAddr{IP: to.AsSlice()}
		p.kernelID = runtime.GOOS == "linux"
	} else {
		var rawErr error
		if p.conn, rawErr = icmp.ListenPacket("ip4:icmp", "0.0.0.0"); rawErr != nil {
			return nil, errors.Join(errors.New("no socket for ping (net.ipv4.ping_group_range, or CAP_NET_RAW)"), err, rawErr)
		}
		p.to = &net.IPAddr{IP: to.AsSlice()}
	}
	p.addr = to
	return &packetStream{c: c, id: id, conn: p}, nil
}

func (p *packetStream) run() {
	defer p.conn.Close()
	b := make([]byte, header+65535)
	for last := time.Now(); ; {
		if used := time.Unix(0, p.used.Load()); used.After(last) {
			last = used
		}
		if time.Since(last) >= idleTimeout {
			p.closed(closeDone)
			return
		}
		p.conn.SetReadDeadline(last.Add(idleTimeout))
		n, err := p.conn.Read(b[header:])
		switch {
		case errors.Is(err, os.ErrDeadlineExceeded):
		case errors.Is(err, net.ErrClosed):
			return
		case err != nil: // the target answered with an ICMP error
			p.closed(closeCode(err))
			return
		default:
			last = time.Now()
			// An empty datagram is a datagram. Of a ping, 0 bytes are none (pingConn).
			if _, ping := p.conn.(*pingConn); n > 0 || !ping {
				p.c.sendFrame(msgData, p.id, b[:header+n])
			}
		}
	}
}

func (p *packetStream) closed(why byte) {
	p.c.forget(p.id)
	p.c.sendClose(p.id, why)
}

// receive: a datagram that does not go out is lost, as in any network. An ICMP error comes back
// from Read or from the next Write, which sees it first.
func (p *packetStream) receive(data []byte) {
	p.used.Store(time.Now().UnixNano())
	if _, err := p.conn.Write(data); errors.Is(err, syscall.ECONNREFUSED) {
		p.closed(closeRefused)
		p.conn.Close()
	}
}

func (p *packetStream) window(int) {}
func (p *packetStream) end()       {}
func (p *packetStream) close()     { p.conn.Close() }

// pingConn sends echo requests and reads the replies. The payload is the sequence number and
// the data of the ping.
type pingConn struct {
	conn     *icmp.PacketConn
	to       net.Addr
	addr     netip.Addr
	id       int
	kernelID bool // the kernel writes the ID and hands us only our replies
}

func (p *pingConn) Write(b []byte) (int, error) {
	if len(b) < 2 {
		return 0, errors.New("no ping")
	}
	m := icmp.Message{Type: ipv4.ICMPTypeEcho, Body: &icmp.Echo{ID: p.id, Seq: int(binary.BigEndian.Uint16(b)), Data: b[2:]}}
	out, err := m.Marshal(nil)
	if err != nil {
		return 0, err
	}
	return p.conn.WriteTo(out, p.to)
}

func (p *pingConn) Read(b []byte) (int, error) {
	n, from, err := p.conn.ReadFrom(b)
	if err != nil {
		return 0, err
	}
	m, err := icmp.ParseMessage(protoICMP, b[:n])
	if err != nil || m.Type != ipv4.ICMPTypeEchoReply || addrOf(from) != p.addr {
		return 0, nil
	}
	echo := m.Body.(*icmp.Echo)
	if !p.kernelID && echo.ID != p.id {
		return 0, nil
	}
	data := echo.Data // not a part of b
	binary.BigEndian.PutUint16(b, uint16(echo.Seq))
	return 2 + copy(b[2:], data), nil
}

func (p *pingConn) SetReadDeadline(t time.Time) error { return p.conn.SetReadDeadline(t) }
func (p *pingConn) Close() error                      { return p.conn.Close() }

func addrOf(a net.Addr) netip.Addr {
	switch a := a.(type) {
	case *net.UDPAddr:
		return a.AddrPort().Addr().Unmap()
	case *net.IPAddr:
		ip, _ := netip.AddrFromSlice(a.IP)
		return ip.Unmap()
	}
	return netip.Addr{}
}
