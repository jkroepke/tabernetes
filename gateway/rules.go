package main

import (
	"fmt"
	"net"
	"net/netip"
	"strconv"
	"strings"
	"sync"
	"time"
)

// What a pod does not reach without -allow: everything that is not the public internet. Such an address
// would lead into the network of this server: to other containers, to the router at home, or to
// the metadata service of a cloud (169.254.169.254) with its credentials.
var private = mustRules(
	"0.0.0.0/8",
	"10.0.0.0/8",
	"100.64.0.0/10",
	"127.0.0.0/8",
	"169.254.0.0/16",
	"172.16.0.0/12",
	"192.0.0.0/24",
	"192.168.0.0/16",
	"198.18.0.0/15",
	"224.0.0.0/4",
	"240.0.0.0/4",
	"0.0.0.0/0:25", // mail: spam would come from the address of this server
)

// rule is a network, and a port in it (0: all, and ping).
type rule struct {
	net  netip.Prefix
	port uint16
}

func parseRule(s string) (rule, error) {
	cidr, port, hasPort := strings.Cut(s, ":")
	if !strings.Contains(cidr, "/") {
		cidr += "/32"
	}
	p, err := netip.ParsePrefix(cidr)
	if err != nil || !p.Addr().Is4() {
		return rule{}, fmt.Errorf("%q: want an IPv4 network, CIDR[:port]", s)
	}
	r := rule{net: p.Masked()}
	if hasPort {
		n, err := strconv.ParseUint(port, 10, 16)
		if err != nil || n == 0 {
			return rule{}, fmt.Errorf("%q: %q is no port", s, port)
		}
		r.port = uint16(n)
	}
	return r, nil
}

func parseRules(l []string) ([]rule, error) {
	out := make([]rule, 0, len(l))
	for _, s := range l {
		r, err := parseRule(s)
		if err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, nil
}

func mustRules(l ...string) []rule {
	r, err := parseRules(l)
	if err != nil {
		panic(err)
	}
	return r
}

func matches(l []rule, to netip.AddrPort) bool {
	for _, r := range l {
		if r.net.Contains(to.Addr()) && (r.port == 0 || r.port == to.Port()) {
			return true
		}
	}
	return false
}

// rules decide where the pods may go: -deny, then -allow, then everything but private and the
// addresses of this server.
type rules struct {
	allow, deny []rule

	mu    sync.Mutex
	own   map[netip.Addr]bool
	until time.Time
}

func newRules(allow, deny []string) (*rules, error) {
	a, err := parseRules(allow)
	if err != nil {
		return nil, fmt.Errorf("-allow %w", err)
	}
	d, err := parseRules(deny)
	if err != nil {
		return nil, fmt.Errorf("-deny %w", err)
	}
	return &rules{allow: a, deny: d}, nil
}

// allows decides about to; its port is 0 for a ping.
func (r *rules) allows(to netip.AddrPort) bool {
	switch {
	case matches(r.deny, to):
		return false
	case matches(r.allow, to):
		return true
	}
	return !matches(private, to) && !r.isOwn(to.Addr())
}

// isOwn: a public address of this server is no way around its firewall to what listens here.
func (r *rules) isOwn(a netip.Addr) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	if now := time.Now(); now.After(r.until) {
		addrs, err := net.InterfaceAddrs()
		if err != nil {
			return true // better no way than the wrong one
		}
		r.own = map[netip.Addr]bool{}
		for _, x := range addrs {
			if p, err := netip.ParsePrefix(x.String()); err == nil {
				r.own[p.Addr().Unmap()] = true
			}
		}
		r.until = now.Add(10 * time.Second)
	}
	return r.own[a]
}
