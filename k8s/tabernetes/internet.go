package main

import (
	"context"
	"net"
	"slices"
	"strings"
	"syscall/js"

	"golang.org/x/net/dns/dnsmessage"
)

// The way of the tab pods to the internet. A page has no sockets, so without
// more, a name outside the cluster has the address fetchAdapterIP, and only HTTP
// to it works. When the page has a gateway (the option gateway of createCluster,
// backend/gateway/ is the server), the names have their real addresses, and the worker of a
// pod sends TCP, UDP and pings there (web/src/gateway.js) once Go has checked the
// NetworkPolicies.

// upstream answers a DNS query (the message) about a name outside the cluster, with
// nil when it cannot.
type upstream func(ctx context.Context, query []byte) []byte

// internet is the Gateway of the tab that runs the pod, or undefined.
func (v *vmPod) internet() js.Value { return v.tp.n.host.Get("vm").Get("internet") }

// upstream is the name server of the gateway, or nil without one. tcp: the pod
// asks over TCP, so the answer may have any size.
func (v *vmPod) upstream(tcp bool) upstream {
	gw := v.internet()
	if !gw.Truthy() {
		return nil
	}
	return func(ctx context.Context, query []byte) []byte {
		q := js.Global().Get("Uint8Array").New(len(query))
		js.CopyBytesToJS(q, query)
		a, err := awaitPromise(ctx, gw.Call("resolve", q, tcp))
		if err != nil || !a.Truthy() {
			return nil
		}
		answer := make([]byte, a.Length())
		js.CopyBytesToGo(answer, a)
		return answer
	}
}

// inCluster tells whether ip belongs to a pod, a Service or a node. fetchAdapterIP
// does not come here.
func inCluster(ip string) bool { return inClusterNet(ip) || inNet(ip, nodeCIDR) }

const reverseZone = ".in-addr.arpa"

// reversed returns the address of a name in reverseZone without that, or nil.
func reversed(rev string) net.IP {
	parts := strings.Split(rev, ".")
	if len(parts) != 4 {
		return nil
	}
	slices.Reverse(parts)
	return net.ParseIP(strings.Join(parts, "."))
}

// isRelativeName tells whether a pod means name relative to its search domains.
func isRelativeName(name string) bool {
	last := name[strings.LastIndexByte(name, '.')+1:]
	return last == name || last == "svc" || last == "pod" || last == "local" || last == "cluster"
}

// isExternalName tells whether the upstream name server knows fqdn, not the cluster.
func isExternalName(fqdn string) bool {
	name := strings.TrimSuffix(strings.ToLower(fqdn), ".")
	if rev, ok := strings.CutSuffix(name, reverseZone); ok {
		ip := reversed(rev)
		return ip != nil && !inCluster(ip.String())
	}
	return !isRelativeName(name)
}

// realAddresses puts the real addresses in the place of fetchAdapterIP, which
// lookup returns for the target of an ExternalName.
func realAddresses(ctx context.Context, up upstream, answers []dnsmessage.Resource) []dnsmessage.Resource {
	var out []dnsmessage.Resource
	for _, r := range answers {
		if a, ok := r.Body.(*dnsmessage.AResource); !ok || net.IP(a.A[:]).String() != fetchAdapterIP {
			out = append(out, r)
			continue
		}
		name := r.Header.Name
		for _, ip := range askUpstream(ctx, up, name) {
			out = append(out, rrA(name.String(), ip))
		}
	}
	return out
}

// askUpstream returns the IPv4 addresses of name.
func askUpstream(ctx context.Context, up upstream, name dnsmessage.Name) []string {
	query, err := (&dnsmessage.Message{
		Header:    dnsmessage.Header{ID: 1, RecursionDesired: true},
		Questions: []dnsmessage.Question{{Name: name, Type: dnsmessage.TypeA, Class: dnsmessage.ClassINET}},
	}).Pack()
	if err != nil {
		return nil
	}
	var m dnsmessage.Message
	if m.Unpack(up(ctx, query)) != nil {
		return nil
	}
	var ips []string
	for _, r := range m.Answers {
		if a, ok := r.Body.(*dnsmessage.AResource); ok {
			ips = append(ips, net.IP(a.A[:]).String())
		}
	}
	return ips
}
