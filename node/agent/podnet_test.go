package main

import (
	"bytes"
	"context"
	"encoding/binary"
	"io"
	"net"
	"net/netip"
	"slices"
	"testing"
	"time"

	"github.com/vishvananda/netlink"
)

func ipv4(from, to string, data ...byte) []byte {
	b := make([]byte, 20, 20+len(data))
	b[0], b[9] = 0x45, 1 // ICMP
	binary.BigEndian.PutUint16(b[2:], uint16(20+len(data)))
	src, dst := netip.MustParseAddr(from).As4(), netip.MustParseAddr(to).As4()
	copy(b[12:], src[:])
	copy(b[16:], dst[:])
	return append(b, data...)
}

func testPodNet(local bool) *podNet {
	n := &podNet{ip: netip.MustParseAddr("100.80.0.3"), local: local}
	subnet := netip.MustParsePrefix("10.244.2.0/24")
	n.subnet.Store(&subnet)
	return n
}

func TestPodNetIncoming(t *testing.T) {
	const pod = "10.244.1.4"
	for _, x := range []struct {
		from, to  string
		ok, local bool // local: only with a network of its own
	}{
		{pod, "10.244.2.7", true, false},
		{"100.80.1.1", "10.244.2.7", true, false},
		{pod, "100.80.0.3", true, true},
		{pod, "10.244.2.0", true, true},
		{pod, "10.244.2.1", true, true},
		// no further than here
		{pod, "192.168.1.1", false, false},
		{pod, "1.1.1.1", false, false},
		{pod, "127.0.0.1", false, false},
		{pod, "172.17.0.1", false, false},
		{pod, "10.96.0.1", false, false},
		{pod, "10.244.3.7", false, false},
		{pod, "100.80.0.1", false, false},
		{pod, "224.0.0.1", false, false},
		{pod, "255.255.255.255", false, false},
		// nobody else than the pods and nodes in the browsers
		{"192.168.1.1", "10.244.2.7", false, false},
		{"127.0.0.1", "10.244.2.7", false, false},
		{"10.244.2.8", "10.244.2.7", false, false},
		{"100.80.0.3", "10.244.2.7", false, false},
		{"100.80.0.1", "10.244.2.7", false, false},
	} {
		for _, local := range []bool{true, false} {
			if got, want := testPodNet(local).incoming(ipv4(x.from, x.to)), x.ok && (local || !x.local); got != want {
				t.Errorf("%s -> %s, local %v: %v, want %v", x.from, x.to, local, got, want)
			}
		}
	}
	n := testPodNet(true)
	options := ipv4(pod, "10.244.2.7", 131, 7, 4, 192, 168, 1, 1, 0) // a source route
	options[0] = 0x47
	for _, p := range [][]byte{options, append([]byte{0x60}, make([]byte, 39)...), ipv4(pod, "10.244.2.7")[:19], nil} {
		if n.incoming(p) {
			t.Errorf("% x came in", p)
		}
	}
	// to the node: no VXLAN, which the kernel would unpack and route on, and nothing else with a packet inside
	udp := func(to string, port uint16) []byte {
		p := ipv4(pod, to, 0x10, 0, byte(port>>8), byte(port), 0, 8, 0, 0)
		p[9] = 17
		return p
	}
	for _, to := range []string{"100.80.0.3", "10.244.2.0", "10.244.2.1"} {
		ipip := ipv4(pod, to, make([]byte, 20)...)
		ipip[9] = 4
		if n.incoming(udp(to, 8472)) || n.incoming(udp(to, 8472)[:24]) || n.incoming(ipip) {
			t.Errorf("a tunnel to %s", to)
		}
		if !n.incoming(udp(to, 53)) {
			t.Errorf("no UDP to %s", to)
		}
	}
	if !n.incoming(udp("10.244.2.7", 8472)) {
		t.Error("a pod may have that port")
	}
	n.subnet.Store(nil)
	if n.incoming(ipv4(pod, "10.244.2.7")) {
		t.Error("a packet came in before the network of the pods was known")
	}
}

func TestPodNetOutgoing(t *testing.T) {
	n := testPodNet(true)
	for from, want := range map[string]bool{"10.244.2.7": true, "100.80.0.3": true, "10.244.1.4": false, "172.17.0.2": false} {
		if got := n.outgoing(ipv4(from, "10.244.1.9")); got != want {
			t.Errorf("from %s: %v", from, got)
		}
	}
}

func TestFlannelSubnet(t *testing.T) {
	got, ok := flannelSubnet("FLANNEL_NETWORK=10.244.0.0/16\nFLANNEL_SUBNET=10.244.2.1/24\nFLANNEL_MTU=1450\n")
	if !ok || got.String() != "10.244.2.0/24" {
		t.Error(got, ok)
	}
	for _, env := range []string{"", "FLANNEL_SUBNET=", "FLANNEL_SUBNET=fd00::1/64"} {
		if got, ok := flannelSubnet(env); ok {
			t.Error(env, got)
		}
	}
}

// flannel has a node in a browser and one in Docker.
func TestThroughBrowser(t *testing.T) {
	mac := func(b byte) net.HardwareAddr { return net.HardwareAddr{2, 0, 0, 0, 0, b} }
	var routes []netlink.Route
	var arp, fdb []netlink.Neigh
	for i, public := range []string{"100.80.0.2", "172.17.0.4"} {
		gw := net.IPv4(10, 244, byte(i), 0)
		routes = append(routes, netlink.Route{Dst: &net.IPNet{IP: gw.To4(), Mask: net.CIDRMask(24, 32)}, Gw: gw})
		arp = append(arp, netlink.Neigh{IP: gw, HardwareAddr: mac(byte(i))})
		fdb = append(fdb, netlink.Neigh{IP: net.ParseIP(public), HardwareAddr: mac(byte(i))})
	}
	want := []netip.Prefix{netip.MustParsePrefix("10.244.0.0/25"), netip.MustParsePrefix("10.244.0.128/25")}
	if got := throughBrowser(routes, arp, fdb); !slices.Equal(got, want) {
		t.Errorf("got %v, want %v", got, want)
	}
}

// Packets in both directions, and a second channel takes over from the first one.
func TestPodNetServe(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	n := testPodNet(true)
	kernel, tun := net.Pipe()
	n.tun = tun
	go n.send(tun)
	channel := func() net.Conn {
		page, agent := net.Pipe() // each Write is a message, as on a data channel
		page.SetDeadline(time.Now().Add(5 * time.Second))
		go n.serve(ctx, agent)
		b := make([]byte, 10)
		if _, err := page.Write([]byte{msgHello}); err != nil {
			t.Fatal(err)
		}
		if size, err := page.Read(b); err != nil || !bytes.Equal(b[:size], []byte{msgHello}) {
			t.Fatal(b[:size], err)
		}
		for len(n.current()) == 0 {
			time.Sleep(time.Millisecond)
		}
		return page
	}
	kernel.SetDeadline(time.Now().Add(5 * time.Second))
	b := make([]byte, 64<<10)
	out := func(page net.Conn, i byte) {
		t.Helper()
		p := ipv4("10.244.2.7", "10.244.1.4", i)
		if _, err := kernel.Write(p); err != nil {
			t.Fatal(err)
		}
		if size, err := page.Read(b); err != nil || !bytes.Equal(b[:size], append([]byte{msgPackets}, p...)) {
			t.Fatalf("% x, %v", b[:size], err)
		}
	}
	first := channel()
	out(first, 1)
	good := ipv4("10.244.1.4", "10.244.2.7", 5, 6)
	m := slices.Concat([]byte{msgPackets}, ipv4("10.244.1.4", "192.168.1.1"), good, []byte{0x45, 0, 0xff, 0xff})
	go first.Write(m)
	if size, err := kernel.Read(b); err != nil || !bytes.Equal(b[:size], good) {
		t.Fatalf("% x, %v", b[:size], err)
	}
	before := n.current()[0]
	second := channel()
	for n.current()[len(n.current())-1] == before {
		time.Sleep(time.Millisecond)
	}
	out(second, 2)
	second.Close()
	for len(n.current()) > 1 {
		time.Sleep(time.Millisecond)
	}
	out(first, 3)
	cancel()
	if _, err := first.Read(b); err != io.EOF {
		t.Error("the channel is open without the node:", err)
	}
}

func (n *podNet) current() []*podWay {
	n.mu.Lock()
	defer n.mu.Unlock()
	return slices.Clone(n.ways)
}
