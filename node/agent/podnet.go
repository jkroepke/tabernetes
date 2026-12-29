package main

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/netip"
	"os"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/vishvananda/netlink"
	"golang.org/x/sys/unix"
)

// The way between the pods of this node and those in the browsers, for a node in Docker. The kernel routes
// the packets for them to a TUN device, and they go as they are over a data channel "pods" to the page, which has a
// router for this node as it has for one in a tab (web/src/nodepods.ts). Between nodes in Docker, flannel
// keeps its VXLAN.
//
// The page opens the channel, so nothing changes with one that does not know about it. It is the control plane and may
// start any pod here. But the packets come from the pods in the browsers, and those of other people's browsers too
// (join --remote): they get to the pods of this node and to the node, and no further (podNet.incoming).

const (
	podNetDevice = "tabernetes0"
	// Nothing on this way needs small packets, and flannel gives the pods here nearly the 64 KiB of pasta. With less, the first
	// large datagram to each address gets lost, until the pod knows. It fits into a message behind a full batch.
	podNetMTU     = 32000
	flannelDevice = "flannel.1"

	// msgPackets is the type of a message with IP packets, one behind the other.
	msgPackets = 9
	// featurePods is behind the hello of the gateway: this agent has the channel "pods".
	featurePods = 2

	podNetBatch = 32 << 10 // bytes in a message
	podNetQueue = 512      // packets that wait for a channel, the next ones get lost
)

var (
	// The networks of the pods and of the nodes (k8s/tabernetes/main.go). flannel has a longer prefix for each node that it reaches.
	podsPrefix  = netip.MustParsePrefix("10.244.0.0/16")
	nodesPrefix = netip.MustParsePrefix("100.80.0.0/23")
	apiserver   = netip.MustParseAddr(apiserverIP)
)

type podNet struct {
	ip    netip.Addr // of the node
	local bool       // the page may reach the node itself, not only its pods
	tun   io.ReadWriter

	subnet atomic.Pointer[netip.Prefix] // of the pods here, once flannel knows it
	mu     sync.Mutex
	ways   []*podWay // the last one is in use: a tab that closes says nothing, and the page makes a new one
}

// podWay is one data channel.
type podWay struct{ out chan []byte }

// startPodNet makes the device and its routes. They stay when no tab is there: what is sent then gets lost, as on a cable that
// is not plugged in, and the connections of the pods wait.
func startPodNet(ctx context.Context, ip string) (*podNet, error) {
	addr, err := netip.ParseAddr(ip)
	if err != nil {
		return nil, err
	}
	n := &podNet{ip: addr, local: inUserNS}
	if !n.local {
		// With the network of the host, the address of the node is one of the host.
		interfaces, err := net.Interfaces()
		n.local = err == nil && onContainerNetwork(interfaces, interfaceDriver)
	}
	tun, err := openTUN(podNetDevice)
	if err != nil {
		return nil, fmt.Errorf("TUN device: %w", err)
	}
	link, err := setupTUN(addr)
	if err != nil {
		tun.Close()
		return nil, err
	}
	n.tun = tun
	context.AfterFunc(ctx, func() { tun.Close() })
	go n.send(tun)
	go n.follow(ctx, link)
	return n, nil
}

func openTUN(name string) (*os.File, error) {
	// not blocking, so that the runtime waits for packets and Close ends that
	fd, err := unix.Open("/dev/net/tun", unix.O_RDWR|unix.O_CLOEXEC|unix.O_NONBLOCK, 0)
	if err != nil {
		return nil, err
	}
	req, err := unix.NewIfreq(name)
	if err == nil {
		req.SetUint16(unix.IFF_TUN | unix.IFF_NO_PI)
		err = unix.IoctlIfreq(fd, unix.TUNSETIFF, req)
	}
	if err != nil {
		unix.Close(fd)
		return nil, err
	}
	return os.NewFile(uintptr(fd), name), nil
}

func setupTUN(ip netip.Addr) (netlink.Link, error) {
	link, err := netlink.LinkByName(podNetDevice)
	if err != nil {
		return nil, err
	}
	// The address of the node, which is on lo too: flannel masquerades with it what a pod sends to a node.
	own := netip.PrefixFrom(ip, 32)
	if err := errors.Join(
		netlink.LinkSetMTU(link, podNetMTU),
		netlink.AddrReplace(link, &netlink.Addr{IPNet: ipNet(own)}),
		netlink.LinkSetUp(link),
	); err != nil {
		return nil, err
	}
	for _, to := range []netip.Prefix{podsPrefix, nodesPrefix} {
		// Not in place of another one: with the network of the host, that is the one of another cluster there.
		if err := netlink.RouteAdd(podNetRoute(link, to, ip)); err != nil {
			return nil, fmt.Errorf("route to %s: %w", to, err)
		}
	}
	return link, nil
}

func ipNet(p netip.Prefix) *net.IPNet {
	return &net.IPNet{IP: p.Addr().AsSlice(), Mask: net.CIDRMask(p.Bits(), p.Addr().BitLen())}
}

func podNetRoute(link netlink.Link, to netip.Prefix, src netip.Addr) *netlink.Route {
	return &netlink.Route{LinkIndex: link.Attrs().Index, Dst: ipNet(to), Src: src.AsSlice(), Scope: netlink.SCOPE_LINK}
}

// follow keeps up with flannel: with the network of the pods here, and with its routes.
func (n *podNet) follow(ctx context.Context, link netlink.Link) {
	changes := make(chan netlink.RouteUpdate, 64)
	if err := netlink.RouteSubscribe(changes, ctx.Done()); err != nil {
		log.Printf("pod network: %v", err)
		changes = nil
	}
	said := ""
	for {
		if err := n.sync(link); err != nil && err.Error() != said && ctx.Err() == nil {
			said = err.Error()
			log.Printf("pod network: %v", err)
		}
		wait := 5 * time.Second
		if n.subnet.Load() == nil {
			wait = 250 * time.Millisecond
		}
		select {
		case <-ctx.Done():
			return
		case _, ok := <-changes:
			if !ok {
				changes = nil
			}
			for len(changes) > 0 {
				<-changes
			}
		case <-time.After(wait):
		}
	}
}

func (n *podNet) sync(link netlink.Link) error {
	env, err := os.ReadFile(flannelEnv)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil // flannel has not started
		}
		return err
	}
	if subnet, ok := flannelSubnet(string(env)); ok {
		if old := n.subnet.Load(); old == nil || *old != subnet {
			// Nobody has the other addresses of the pods here. Without this, the packets for them go to the page, which refuses them.
			// Not on the host: this route belongs to no device, so it would stay there after us.
			if n.local {
				if old != nil {
					_ = netlink.RouteDel(unreachable(*old))
				}
				if err := netlink.RouteReplace(unreachable(subnet)); err != nil {
					return fmt.Errorf("route for %s: %w", subnet, err)
				}
			}
			n.subnet.Store(&subnet)
		}
	}
	return errors.Join(n.checkSources(), syncBrowserNodes(link, n.ip))
}

func unreachable(subnet netip.Prefix) *netlink.Route {
	return &netlink.Route{Dst: ipNet(subnet), Type: unix.RTN_UNREACHABLE, Priority: 4096}
}

// checkSources makes the kernel drop what comes with VXLAN from an address that is not there. Another container on the Docker network
// could send packets as a pod of this node to the browsers otherwise (podNet.outgoing sees no difference).
func (n *podNet) checkSources() error {
	const conf = "/proc/sys/net/ipv4/conf/"
	var errs []error
	set := func(name, want string) {
		now, err := os.ReadFile(conf + name + "/rp_filter")
		if err == nil && strings.TrimSpace(string(now)) != want {
			err = os.WriteFile(conf+name+"/rp_filter", []byte(want), 0o644)
		}
		if !errors.Is(err, os.ErrNotExist) { // flannel has not started
			errs = append(errs, err)
		}
	}
	set(flannelDevice, "1")
	if n.local {
		// The larger one of the two counts, and a new network namespace has "all" from the host: 2 on Ubuntu, which only
		// asks whether there is a route to the address. The devices keep their own value.
		set("all", "0")
	}
	return errors.Join(errs...)
}

// flannelSubnet is the network of the pods of this node in subnet.env.
func flannelSubnet(env string) (netip.Prefix, bool) {
	for line := range strings.Lines(env) {
		if v, ok := strings.CutPrefix(strings.TrimSpace(line), "FLANNEL_SUBNET="); ok {
			p, err := netip.ParsePrefix(v)
			return p.Masked(), err == nil && p.Addr().Is4()
		}
	}
	return netip.Prefix{}, false
}

// syncBrowserNodes takes the pods of the real nodes in browsers (join --here) from flannel. It has a route
// for them, but its VXLAN packets do not get there: the address of such a node exists in the browser only. Two routes for
// the halves of the network win over the one of flannel.
func syncBrowserNodes(link netlink.Link, src netip.Addr) error {
	want, err := browserNodes()
	if err != nil {
		return err
	}
	have, err := netlink.RouteListFiltered(netlink.FAMILY_V4, &netlink.Route{LinkIndex: link.Attrs().Index}, netlink.RT_FILTER_OIF)
	if err != nil {
		return err
	}
	var errs []error
	for _, r := range have {
		to, ok := prefixOf(r.Dst)
		if !ok || to.Bits() <= podsPrefix.Bits() || !podsPrefix.Contains(to.Addr()) {
			continue
		}
		if i := slices.Index(want, to); i >= 0 {
			want = slices.Delete(want, i, i+1)
		} else {
			errs = append(errs, netlink.RouteDel(&r))
		}
	}
	for _, to := range want {
		errs = append(errs, netlink.RouteReplace(podNetRoute(link, to, src)))
	}
	return errors.Join(errs...)
}

// browserNodes returns the halves of the pod networks whose node has an address in nodesPrefix for flannel.
func browserNodes() ([]netip.Prefix, error) {
	flannel, err := netlink.LinkByName(flannelDevice)
	if err != nil {
		if _, ok := errors.AsType[netlink.LinkNotFoundError](err); ok {
			return nil, nil
		}
		return nil, err
	}
	index := flannel.Attrs().Index
	routes, err1 := netlink.RouteListFiltered(netlink.FAMILY_V4, &netlink.Route{LinkIndex: index}, netlink.RT_FILTER_OIF)
	arp, err2 := netlink.NeighList(index, netlink.FAMILY_V4)
	fdb, err3 := netlink.NeighList(index, unix.AF_BRIDGE)
	if err := errors.Join(err1, err2, err3); err != nil {
		return nil, err
	}
	return throughBrowser(routes, arp, fdb), nil
}

// throughBrowser: a route of flannel has the gateway of the other node, arp its MAC address, and fdb where that is.
func throughBrowser(routes []netlink.Route, arp, fdb []netlink.Neigh) []netip.Prefix {
	var out []netip.Prefix
	for _, r := range routes {
		to, ok := prefixOf(r.Dst)
		if !ok || to.Bits() > 30 {
			continue
		}
		inBrowser := slices.ContainsFunc(arp, func(a netlink.Neigh) bool {
			return a.IP.Equal(r.Gw) && slices.ContainsFunc(fdb, func(f netlink.Neigh) bool {
				ip, ok := netip.AddrFromSlice(f.IP)
				return ok && nodesPrefix.Contains(ip.Unmap()) && slices.Equal(f.HardwareAddr, a.HardwareAddr)
			})
		})
		if !inBrowser {
			continue
		}
		upper := to.Addr().As4()
		binary.BigEndian.PutUint32(upper[:], binary.BigEndian.Uint32(upper[:])|1<<(31-to.Bits()))
		out = append(out, netip.PrefixFrom(to.Addr(), to.Bits()+1), netip.PrefixFrom(netip.AddrFrom4(upper), to.Bits()+1))
	}
	return out
}

func prefixOf(n *net.IPNet) (netip.Prefix, bool) {
	if n == nil {
		return netip.Prefix{}, false
	}
	ip, ok := netip.AddrFromSlice(n.IP)
	bits, size := n.Mask.Size()
	return netip.PrefixFrom(ip.Unmap(), bits), ok && size == 32
}

// addresses returns the ones of an IPv4 packet without options. They could name another way for it.
func addresses(p []byte) (src, dst netip.Addr, ok bool) {
	if len(p) < 20 || p[0] != 0x45 {
		return src, dst, false
	}
	return netip.AddrFrom4([4]byte(p[12:16])), netip.AddrFrom4([4]byte(p[16:20])), true
}

// incoming tells whether a packet of the page may enter: from the pods and nodes elsewhere to the pods here and to the
// node. The kernel would route any other one on, to the internet or to the network of this computer.
func (n *podNet) incoming(p []byte) bool {
	src, dst, ok := addresses(p)
	subnet := n.subnet.Load()
	if !ok || subnet == nil {
		return false
	}
	if !podsPrefix.Contains(src) && !nodesPrefix.Contains(src) || subnet.Contains(src) || src == n.ip || src == apiserver {
		return false
	}
	// The first two addresses of the subnet are the node: that of flannel.1 and the gateway of the pods.
	if first := subnet.Addr(); dst == n.ip || dst == first || dst == first.Next() {
		return n.local && forNode(p)
	}
	return subnet.Contains(dst)
}

// forNode tells whether the node itself takes the packet. Not the VXLAN of flannel: the kernel would unpack it and route what is
// inside, anywhere. Between the browsers and this node, there is none.
func forNode(p []byte) bool {
	switch p[9] {
	case unix.IPPROTO_ICMP, unix.IPPROTO_TCP:
		return true
	case unix.IPPROTO_UDP:
		if binary.BigEndian.Uint16(p[6:])&0x1fff != 0 {
			return true // a later fragment is nothing without the first one, which has the whole header of UDP
		}
		return len(p) >= 28 && binary.BigEndian.Uint16(p[22:]) != vxlanPort
	}
	return false
}

// outgoing tells whether a packet comes from here: another node on the Docker network could send one with VXLAN.
func (n *podNet) outgoing(p []byte) bool {
	src, _, ok := addresses(p)
	subnet := n.subnet.Load()
	return ok && (src == n.ip || subnet != nil && subnet.Contains(src))
}

// send hands the packets of the kernel to the channel in use.
func (n *podNet) send(tun io.Reader) {
	b := make([]byte, 64<<10)
	for {
		size, err := tun.Read(b)
		if err != nil {
			if !errors.Is(err, os.ErrClosed) && !errors.Is(err, io.EOF) {
				log.Printf("pod network: %v", err)
			}
			return
		}
		if !n.outgoing(b[:size]) {
			continue
		}
		n.mu.Lock()
		if len(n.ways) > 0 {
			// When the channel is slower than the pods, their TCP sees that by the loss. It leaves room for the
			// others: nobody sends a ping again.
			out, most := n.ways[len(n.ways)-1].out, podNetQueue
			if b[9] == unix.IPPROTO_TCP {
				most = podNetQueue * 3 / 4
			}
			if len(out) < most { // only this goroutine puts something in
				out <- slices.Clone(b[:size])
			}
		}
		n.mu.Unlock()
	}
}

// receive writes the packets of a message to the kernel.
func (n *podNet) receive(b []byte) {
	for len(b) >= 20 {
		size := int(binary.BigEndian.Uint16(b[2:]))
		if size < 20 || size > len(b) {
			return
		}
		if p := b[:size]; n.incoming(p) {
			_, _ = n.tun.Write(p)
		}
		b = b[size:]
	}
}

// serve carries packets over one channel until it closes. The page says hello first, as to the gateway.
func (n *podNet) serve(ctx context.Context, raw io.ReadWriteCloser) {
	defer raw.Close()
	stop := context.AfterFunc(ctx, func() { raw.Close() })
	defer stop()
	b := make([]byte, 64<<10)
	if size, err := raw.Read(b); err != nil || size == 0 || b[0] != msgHello {
		return
	}
	hello := []byte{msgHello}
	if _, err := raw.Write(hello); err != nil {
		return
	}
	way, done := &podWay{out: make(chan []byte, podNetQueue)}, make(chan struct{})
	n.mu.Lock()
	n.ways = append(n.ways, way)
	n.mu.Unlock()
	defer func() {
		n.mu.Lock()
		n.ways = slices.DeleteFunc(n.ways, func(w *podWay) bool { return w == way })
		n.mu.Unlock()
		close(done)
	}()
	go func() {
		// again and again, so that the page notices a channel whose tab is gone
		tick := time.NewTicker(30 * time.Second)
		defer tick.Stop()
		m := make([]byte, 0, podNetBatch+podNetMTU+1)
		for {
			select {
			case <-done:
				return
			case <-tick.C:
				m = append(m[:0], hello...)
			case p := <-way.out:
				m = append(append(m[:0], msgPackets), p...)
				for len(m) < podNetBatch && len(way.out) > 0 {
					m = append(m, <-way.out...)
				}
			}
			if _, err := raw.Write(m); err != nil {
				raw.Close()
				return
			}
		}
	}()
	for {
		size, err := raw.Read(b)
		if err != nil {
			return
		}
		if size > 0 && b[0] == msgPackets {
			n.receive(b[1:size])
		}
	}
}
