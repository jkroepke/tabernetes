package main

import (
	"net"
	"testing"

	"github.com/vishvananda/netlink"
)

func TestUDPForwards(t *testing.T) {
	for _, c := range []struct {
		port      int
		container bool
		want      string
	}{
		{50001, true, "50001,8472"},
		{50001, false, "50001"},
		{0, true, "8472"},
		{0, false, "none"},
	} {
		if got := udpForwards(c.port, c.container); got != c.want {
			t.Errorf("udpForwards(%d, %v) = %q, want %q", c.port, c.container, got, c.want)
		}
	}
}

// Without -a, a pod that sends to an address without a route takes over the
// traffic of other nodes to this one.
func TestContainerAddress(t *testing.T) {
	cidr := func(s string) *net.IPNet {
		ip, n, err := net.ParseCIDR(s)
		if err != nil {
			t.Fatal(err)
		}
		return &net.IPNet{IP: ip, Mask: n.Mask}
	}
	lan := netlink.Route{LinkIndex: 2, Dst: cidr("172.17.0.0/16")}
	for _, c := range []struct {
		name   string
		routes []netlink.Route
		addrs  []string
		want   string
	}{
		{"bridge", []netlink.Route{{LinkIndex: 2, Dst: cidr("0.0.0.0/0")}, lan}, []string{"172.17.0.4/16"}, "172.17.0.4/16"},
		{"default route without a destination", []netlink.Route{lan, {LinkIndex: 2}}, []string{"172.17.0.4/16"}, "172.17.0.4/16"},
		{"half of all addresses on a VPN", []netlink.Route{{LinkIndex: 3, Dst: cidr("0.0.0.0/1")}, {LinkIndex: 2, Dst: cidr("0.0.0.0/0")}}, []string{"172.17.0.4/16"}, "172.17.0.4/16"},
		{"two addresses", []netlink.Route{{LinkIndex: 2}}, []string{"172.17.0.4/16", "172.17.0.5/16"}, ""},
		{"no address", []netlink.Route{{LinkIndex: 2}}, nil, ""},
		{"two default routes", []netlink.Route{{LinkIndex: 2}, {LinkIndex: 3}}, []string{"172.17.0.4/16"}, ""},
		{"no default route", []netlink.Route{lan}, []string{"172.17.0.4/16"}, ""},
	} {
		got := containerAddress(
			func(netlink.Link, int) ([]netlink.Route, error) { return c.routes, nil },
			func(l netlink.Link, _ int) (addrs []netlink.Addr, _ error) {
				if l.Attrs().Index != 2 {
					t.Errorf("%s: addresses of link %d", c.name, l.Attrs().Index)
				}
				for _, a := range c.addrs {
					addrs = append(addrs, netlink.Addr{IPNet: cidr(a)})
				}
				return addrs, nil
			})
		if got != c.want {
			t.Errorf("%s: %q, want %q", c.name, got, c.want)
		}
	}
}

func TestOnContainerNetwork(t *testing.T) {
	const up = net.FlagUp
	lo := net.Interface{Name: "lo", Flags: up | net.FlagLoopback}
	drivers := map[string]string{"eth0": "veth", "eth1": "veth", "veth12": "veth", "ens3": "virtio_net", "docker0": "bridge", "lan0": "macvlan", "ip0": "ipvlan"}
	for _, c := range []struct {
		name       string
		interfaces []net.Interface
		want       bool
	}{
		{"bridge", []net.Interface{lo, {Name: "eth0", Flags: up}}, true},
		{"tunnel device of the kernel", []net.Interface{lo, {Name: "tunl0"}, {Name: "eth0", Flags: up}}, true},
		{"two bridges", []net.Interface{lo, {Name: "eth0", Flags: up}, {Name: "eth1", Flags: up}}, true},
		{"host", []net.Interface{lo, {Name: "ens3", Flags: up}, {Name: "docker0", Flags: up}, {Name: "veth12", Flags: up}}, false},
		{"macvlan", []net.Interface{lo, {Name: "lan0", Flags: up}}, false},
		{"ipvlan", []net.Interface{lo, {Name: "ip0", Flags: up}}, false},
		{"bridge and macvlan", []net.Interface{lo, {Name: "eth0", Flags: up}, {Name: "lan0", Flags: up}}, false},
		{"none", []net.Interface{lo}, false},
	} {
		if got := onContainerNetwork(c.interfaces, func(name string) string { return drivers[name] }); got != c.want {
			t.Errorf("%s: %v, want %v", c.name, got, c.want)
		}
	}
}

func TestForwardDNS(t *testing.T) {
	for _, c := range []struct{ name, resolv, conf, server string }{
		{"a server outside", "nameserver 192.168.65.7\n", "nameserver 192.168.65.7\n", ""},
		{"two on loopback", "nameserver 1.1.1.1\nnameserver 127.0.0.53\nnameserver 127.0.0.11", "nameserver 1.1.1.1\nnameserver 169.254.0.53\n", "127.0.0.53"},
		{"the network of a user", "nameserver 127.0.0.11\noptions ndots:0\n", "nameserver 169.254.0.53\noptions ndots:0\n", "127.0.0.11"},
		{"IPv6", "nameserver ::1\n", "nameserver ::1\n", ""},
	} {
		if conf, server := forwardDNS(c.resolv); conf != c.conf || server != c.server {
			t.Errorf("%s: got %q, server %q", c.name, conf, server)
		}
	}
}
