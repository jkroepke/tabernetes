package main

import (
	"net"
	"testing"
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
		{"the server of a VPC", "# x\nnameserver 10.0.0.2\nsearch a.b\n", "# x\nnameserver 169.254.0.53\nsearch a.b\n", "10.0.0.2"},
		{"a home router and others", "nameserver 1.1.1.1\nnameserver 10.0.0.1\nnameserver 10.0.0.2", "nameserver 1.1.1.1\nnameserver 169.254.0.53\n", "10.0.0.1"},
		{"the network of a user", "nameserver 127.0.0.11\noptions ndots:0\n", "nameserver 169.254.0.53\noptions ndots:0\n", "127.0.0.11"},
		{"outside the range", "nameserver 10.0.2.3\nnameserver fd00::1\n", "nameserver 10.0.2.3\nnameserver fd00::1\n", ""},
	} {
		if conf, server := forwardDNS(c.resolv); conf != c.conf || server != c.server {
			t.Errorf("%s: got %q, server %q", c.name, conf, server)
		}
	}
}
