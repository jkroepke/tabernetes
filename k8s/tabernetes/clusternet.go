package main

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"maps"
	"math"
	"math/rand/v2"
	"net"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	corev1 "k8s.io/api/core/v1"
	discoveryv1 "k8s.io/api/discovery/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/informers"
	"k8s.io/client-go/tools/cache"

	"golang.org/x/net/dns/dnsmessage"
)

// The cluster network of the pods on the tab nodes. A pod VM has a network
// card and no network behind it. vmworker.js asks Go about the first packet
// of each TCP connection, UDP flow or ping of a pod to an address of the
// cluster (vmPod.outbound), and hands it the DNS queries (vmPod.resolve).
// Go plays kube-proxy and CoreDNS for them:
//
//   - a ClusterIP, the address of a load balancer (loadbalancer.go) and a
//     NodePort of any node go to a ready endpoint of the Service, at random,
//     as kube-proxy in iptables mode does;
//   - a pod on a tab node gets the packets straight from the VM of the
//     client (web/src/vmworker.js, wasmkernel/host/flows.mjs): Go is out of
//     the way after its answer, and the flow keeps its endpoint;
//   - a TCP connection to a pod on a joined node goes through the
//     port-forward of the apiserver (podnet.go). There is no way for UDP;
//   - DNS answers what the kubernetes plugin of CoreDNS answers: A records
//     of Services, of the pods behind headless Services (hostname.subdomain
//     of StatefulSet pods too) and of pods (1-2-3-4.ns.pod), SRV records of
//     named ports, CNAME of ExternalName Services and PTR records.
//
// The Services and EndpointSlices come from informers, started on the first
// use, so a cluster without pod traffic does not pay for them.

const (
	clusterDomain = "cluster.local"
	clusterDNSIP  = "10.96.0.10" // the kube-dns Service of addons/coredns.yaml
	dnsTTL        = 5
)

type clusterCache struct {
	svcs   cache.Indexer
	slices cache.Indexer
	// for NetworkPolicy (netpol.go)
	netpols cache.Indexer
	pods    cache.Indexer
	nss     cache.Indexer
	// the name of the node with an IP, or ""
	nodeAt func(ip string) string
}

var (
	clusterCacheOnce sync.Once
	clusterCacheV    *clusterCache
	clusterCacheErr  error
	clusterCacheDone = make(chan struct{})
)

const (
	byServiceIP = "serviceIP"
	byNodePort  = "nodePort"
	byService   = "service"
	byPodIP     = "podIP"
)

// serviceIndexers find a Service by one of its addresses (the ClusterIPs and
// those of its load balancer) and by its node ports ("TCP/30080").
var serviceIndexers = cache.Indexers{
	byServiceIP: func(o any) ([]string, error) {
		svc := o.(*corev1.Service)
		var ips []string
		for _, ip := range svc.Spec.ClusterIPs {
			if ip != "" && ip != corev1.ClusterIPNone {
				ips = append(ips, ip)
			}
		}
		for _, in := range svc.Status.LoadBalancer.Ingress {
			if in.IP != "" {
				ips = append(ips, in.IP)
			}
		}
		return ips, nil
	},
	byNodePort: func(o any) ([]string, error) {
		var ports []string
		for _, p := range o.(*corev1.Service).Spec.Ports {
			if p.NodePort != 0 {
				ports = append(ports, nodePortKey(orTCP(p.Protocol), int(p.NodePort)))
			}
		}
		return ports, nil
	},
}

func nodePortKey(proto corev1.Protocol, port int) string { return fmt.Sprintf("%s/%d", proto, port) }

// clusterNet returns the cache of Services and EndpointSlices once it is
// in sync. The first call starts the informers.
func clusterNet(ctx context.Context) (*clusterCache, error) {
	clusterCacheOnce.Do(func() {
		go func() {
			defer close(clusterCacheDone)
			_, cs, err := podNetClient()
			if err != nil {
				clusterCacheErr = err
				return
			}
			f := informers.NewSharedInformerFactory(cs, 0)
			si := f.Core().V1().Services().Informer()
			si.AddIndexers(serviceIndexers)
			ei := f.Discovery().V1().EndpointSlices().Informer()
			ei.AddIndexers(cache.Indexers{byService: func(o any) ([]string, error) {
				s := o.(*discoveryv1.EndpointSlice)
				if name := s.Labels[discoveryv1.LabelServiceName]; name != "" {
					return []string{s.Namespace + "/" + name}, nil
				}
				return nil, nil
			}})
			udpSoon := cache.ResourceEventHandlerFuncs{
				AddFunc:    func(o any) { recheckUDP(o) },
				UpdateFunc: func(old, o any) { recheckUDP(old, o) },
				DeleteFunc: func(o any) { recheckUDP(o) },
			}
			si.AddEventHandler(udpSoon)
			ei.AddEventHandler(udpSoon)
			npi := f.Networking().V1().NetworkPolicies().Informer()
			npi.AddIndexers(cache.Indexers{cache.NamespaceIndex: cache.MetaNamespaceIndexFunc})
			pi := f.Core().V1().Pods().Informer()
			pi.AddIndexers(cache.Indexers{byPodIP: func(o any) ([]string, error) {
				p := o.(*corev1.Pod)
				if p.Spec.HostNetwork || p.Status.PodIP == "" || p.Status.Phase == corev1.PodSucceeded || p.Status.Phase == corev1.PodFailed {
					return nil, nil
				}
				return []string{p.Status.PodIP}, nil
			}})
			nsi := f.Core().V1().Namespaces().Informer()
			// a change of a policy, or of the labels of a pod or a namespace,
			// can change what the pods may reach outside the cluster
			for _, i := range []cache.SharedIndexInformer{npi, pi, nsi} {
				i.AddEventHandler(cache.ResourceEventHandlerFuncs{
					AddFunc:    func(any) { egressSoon() },
					UpdateFunc: func(any, any) { egressSoon() },
					DeleteFunc: func(any) { egressSoon() },
				})
			}
			f.Start(make(chan struct{}))
			wait, cancel := context.WithTimeout(context.Background(), 30*time.Second)
			defer cancel()
			if !cache.WaitForCacheSync(wait.Done(), si.HasSynced, ei.HasSynced, npi.HasSynced, pi.HasSynced, nsi.HasSynced) {
				clusterCacheErr = errors.New("the Services, EndpointSlices, NetworkPolicies, Pods and Namespaces of the cluster did not sync")
				return
			}
			clusterCacheV = &clusterCache{svcs: si.GetIndexer(), slices: ei.GetIndexer(), netpols: npi.GetIndexer(), pods: pi.GetIndexer(), nss: nsi.GetIndexer(), nodeAt: nodeNameAt}
			egressSoon()
		}()
	})
	select {
	case <-clusterCacheDone:
		return clusterCacheV, clusterCacheErr
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

// clusterNetReady tells whether clusterNet returns at once.
func clusterNetReady() bool {
	select {
	case <-clusterCacheDone:
		return clusterCacheErr == nil
	default:
		return false
	}
}

func (c *clusterCache) service(ns, name string) *corev1.Service {
	o, ok, _ := c.svcs.GetByKey(ns + "/" + name)
	if !ok {
		return nil
	}
	return o.(*corev1.Service)
}

// serviceNameError is the name of a Service in a URL of the terminal, which
// stands where a node stands: without the DNS of the cluster.
type serviceNameError struct{ host, ip string }

func (e serviceNameError) Error() string {
	if e.ip == "" || e.ip == corev1.ClusterIPNone {
		return fmt.Sprintf("Could not resolve host: %s (only pods know the names of Services)", e.host)
	}
	return fmt.Sprintf("Could not resolve host: %s (only pods know the names of Services, the IP of this one is %s)", e.host, e.ip)
}

// checkHost returns an error when host is the name of a Service.
func (c *clusterCache) checkHost(host string) error {
	name := strings.TrimSuffix(strings.TrimSuffix(strings.TrimSuffix(host, "."), "."+clusterDomain), ".svc")
	name, ns, _ := strings.Cut(name, ".")
	if ns == "" {
		ns = "default"
	}
	if svc := c.service(ns, name); svc != nil {
		return serviceNameError{host, svc.Spec.ClusterIP}
	}
	return nil
}

func (c *clusterCache) serviceByIP(ip string) *corev1.Service {
	l, _ := c.svcs.ByIndex(byServiceIP, ip)
	if len(l) == 0 {
		return nil
	}
	return l[0].(*corev1.Service)
}

// endpoint is an address of a Service.
type endpoint struct {
	ip       string
	hostname string // of a pod with hostname and subdomain, for DNS
	ready    bool
	serving  bool // ready, or it still answers while it ends
	node     string
	forNodes []discoveryv1.ForNode // trafficDistribution: PreferSameNode
	pod      *corev1.ObjectReference
	ports    []discoveryv1.EndpointPort
}

// port returns the port of the endpoint behind the port sp of the Service, or 0.
func (e *endpoint) port(sp *corev1.ServicePort) int {
	for _, p := range e.ports {
		if p.Port != nil && ptrOr(p.Name, "") == sp.Name && orTCP(ptrOr(p.Protocol, "")) == orTCP(sp.Protocol) {
			return int(*p.Port)
		}
	}
	return 0
}

// endpoints returns the IPv4 endpoints of svc.
func (c *clusterCache) endpoints(svc *corev1.Service) []endpoint {
	l, _ := c.slices.ByIndex(byService, svc.Namespace+"/"+svc.Name)
	var out []endpoint
	seen := map[string]bool{}
	for _, o := range l {
		s := o.(*discoveryv1.EndpointSlice)
		if s.AddressType != discoveryv1.AddressTypeIPv4 {
			continue
		}
		for _, e := range s.Endpoints {
			if len(e.Addresses) == 0 || seen[e.Addresses[0]] {
				continue
			}
			seen[e.Addresses[0]] = true
			ready := ptrOr(e.Conditions.Ready, true)
			ep := endpoint{ip: e.Addresses[0], hostname: ptrOr(e.Hostname, ""), ready: ready, serving: ptrOr(e.Conditions.Serving, ready), node: ptrOr(e.NodeName, ""), pod: e.TargetRef, ports: s.Ports}
			if e.Hints != nil {
				ep.forNodes = e.Hints.ForNodes
			}
			out = append(out, ep)
		}
	}
	// a stable order for DNS answers and SRV records
	slices.SortFunc(out, func(a, b endpoint) int { return strings.Compare(a.ip, b.ip) })
	return out
}

// protocolICMP is a ping, for the policies: they know TCP, UDP and SCTP.
const protocolICMP corev1.Protocol = "ICMP"

// errNoRoute: nothing has the address, or only TCP gets there.
var errNoRoute = errors.New("no route to host")

// backend is a port of a pod.
type backend struct {
	endpoint
	port    int
	sticky  *affinityKey // of a Service with sessionAffinity: ClientIP
	timeout time.Duration
}

func (b backend) addr() string { return net.JoinHostPort(b.ip, strconv.Itoa(b.port)) }

// client is who opens a connection: a pod, or the terminal, which has the
// address of the node of its tab. The API server and the browser have none.
type client struct {
	ip, node string
	pod      bool
}

// clientOf returns the client with the pod IP src, or the terminal of ctx.
func clientOf(ctx context.Context, src string) client {
	if src != "" {
		c := client{ip: src, pod: true}
		if tp := tabPodByIP(src); tp != nil {
			c.node = tp.n.name
		} else if n := tabNodeByIP(src); n != nil { // the host network
			c.node = n.name
		}
		return c
	}
	if s := sessionFrom(ctx); s != nil {
		s.nodeMu.Lock()
		defer s.nodeMu.Unlock()
		if s.node != nil {
			return client{ip: s.node.ip, node: s.node.name}
		}
	}
	return client{}
}

// affinityKey is a client of a port of a Service.
type affinityKey struct {
	svc    types.UID
	port   string
	client string
}

type affinityEntry struct {
	addr  string // of the endpoint
	until time.Time
}

var (
	affinityMu sync.Mutex
	affinities = map[affinityKey]affinityEntry{}
)

// stick notes that a connection of the client went to b: the next ones go
// there too, until none came for the timeout of the Service.
func (b backend) stick() {
	if b.sticky == nil {
		return
	}
	affinityMu.Lock()
	defer affinityMu.Unlock()
	now := time.Now()
	maps.DeleteFunc(affinities, func(_ affinityKey, e affinityEntry) bool { return now.After(e.until) })
	affinities[*b.sticky] = affinityEntry{addr: b.addr(), until: now.Add(b.timeout)}
}

// servicePort returns the Service behind port of ip, an address of a Service
// or of a node, and its port.
func (c *clusterCache) servicePort(proto corev1.Protocol, ip string, port int) (*corev1.Service, *corev1.ServicePort, error) {
	if isNodePort(ip, port) {
		l, _ := c.svcs.ByIndex(byNodePort, nodePortKey(proto, port))
		for _, o := range l {
			svc := o.(*corev1.Service)
			for i := range svc.Spec.Ports {
				if p := &svc.Spec.Ports[i]; int(p.NodePort) == port && orTCP(p.Protocol) == proto {
					return svc, p, nil
				}
			}
		}
		return nil, nil, fmt.Errorf("dial %s:%d: connect: connection refused (no Service has this NodePort)", ip, port)
	}
	svc := c.serviceByIP(ip)
	if svc == nil {
		if proto != corev1.ProtocolTCP {
			// kube-proxy has no rule for the address, and nobody else answers
			return nil, nil, errDropped
		}
		return nil, nil, fmt.Errorf("dial tcp %s:%d: no Service has this IP", ip, port)
	}
	for i := range svc.Spec.Ports {
		if p := &svc.Spec.Ports[i]; int(p.Port) == port && orTCP(p.Protocol) == proto {
			return svc, p, nil
		}
	}
	return nil, nil, fmt.Errorf("dial %s:%d: the Service %s/%s has no such port", ip, port, svc.Namespace, svc.Name)
}

// backends returns where traffic of from to port of ip, an address of a Service
// or a node, may go, in the order to try: the ready endpoints at random, as
// kube-proxy in iptables mode. Without a ready one, those that still answer
// while they end. via is the "ip:port" where a UDP flow went until now: it
// stays there as long as that endpoint serves, like the conntrack entry that
// kube-proxy does not delete.
func (c *clusterCache) backends(from client, proto corev1.Protocol, ip string, port int, via string) ([]backend, error) {
	svc, sp, err := c.servicePort(proto, ip, port)
	if err != nil {
		return nil, err
	}
	var all []backend
	for _, e := range c.endpoints(svc) {
		b := backend{endpoint: e, port: e.port(sp)}
		if b.port == 0 || !e.serving && !e.ready {
			continue
		}
		if e.serving && via == b.addr() {
			return []backend{b}, nil
		}
		all = append(all, b)
	}
	if len(all) == 0 {
		// kube-proxy rejects it
		return nil, fmt.Errorf("dial %s:%d: the Service %s/%s has no ready endpoint", ip, port, svc.Namespace, svc.Name)
	}
	if !fromSourceRange(svc, from, ip) {
		return nil, errDropped
	}
	if node, ok := c.onlyNode(svc, from, ip, port); ok {
		all = slices.DeleteFunc(all, func(b backend) bool { return b.node != node })
		if len(all) == 0 {
			return nil, errDropped // "has no local endpoints"
		}
	}
	out := slices.DeleteFunc(slices.Clone(all), func(b backend) bool { return !b.ready })
	if len(out) == 0 {
		out = all
	} else if from.node != "" && !slices.ContainsFunc(out, func(b backend) bool { return len(b.forNodes) == 0 }) {
		// trafficDistribution: PreferSameNode
		here := slices.DeleteFunc(slices.Clone(out), func(b backend) bool {
			return !slices.Contains(b.forNodes, discoveryv1.ForNode{Name: from.node})
		})
		if len(here) > 0 {
			out = here
		}
	}
	rand.Shuffle(len(out), func(i, j int) { out[i], out[j] = out[j], out[i] })
	if svc.Spec.SessionAffinity == corev1.ServiceAffinityClientIP {
		key := &affinityKey{svc.UID, nodePortKey(proto, int(sp.Port)), from.ip}
		timeout := corev1.DefaultClientIPServiceAffinitySeconds
		if a := svc.Spec.SessionAffinityConfig; a != nil && a.ClientIP != nil && a.ClientIP.TimeoutSeconds != nil {
			timeout = *a.ClientIP.TimeoutSeconds
		}
		affinityMu.Lock()
		last, ok := affinities[*key]
		affinityMu.Unlock()
		for i := range out {
			out[i].sticky, out[i].timeout = key, time.Duration(timeout)*time.Second
			if ok && out[i].addr() == last.addr && time.Now().Before(last.until) {
				out[0], out[i] = out[i], out[0]
			}
		}
	}
	return out, nil
}

// fromSourceRange tells whether spec.loadBalancerSourceRanges of svc lets from
// reach ip.
func fromSourceRange(svc *corev1.Service, from client, ip string) bool {
	if len(svc.Spec.LoadBalancerSourceRanges) == 0 || from.ip == "" || !inNet(ip, lbCIDR) {
		return true
	}
	return slices.ContainsFunc(svc.Spec.LoadBalancerSourceRanges, func(cidr string) bool { return inNet(from.ip, strings.TrimSpace(cidr)) })
}

// onlyNode returns the node whose endpoints are the only ones for from, when
// svc has a traffic policy "Local". The policy for external traffic does not
// count for pods, as in kube-proxy. A load balancer sends its traffic only to
// nodes with an endpoint, so any endpoint is right there.
func (c *clusterCache) onlyNode(svc *corev1.Service, from client, ip string, port int) (string, bool) {
	switch {
	case isNodePort(ip, port):
		if !from.pod && svc.Spec.ExternalTrafficPolicy == corev1.ServiceExternalTrafficPolicyLocal {
			return c.nodeAt(ip), true
		}
	case !inNet(ip, lbCIDR):
		if from.node != "" && ptrOr(svc.Spec.InternalTrafficPolicy, "") == corev1.ServiceInternalTrafficPolicyLocal {
			return from.node, true
		}
	}
	return "", false
}

// hop is where traffic of a pod goes.
type hop struct {
	vm     *vmPod   // a pod on a tab node: the VMs talk to each other
	port   int      // of that pod
	conn   net.Conn // TCP to anything else
	answer bool     // a ping of a host that is there: the gateway answers it
}

// route decides about a TCP connection, a UDP flow or a ping of a pod (src,
// its IP, or "" for the node: the API server, the terminal and the browser) to
// ip:port, an address of a pod, a Service or a node.
func route(ctx context.Context, proto corev1.Protocol, src, ip string, port int, via string) (h hop, err error) {
	to := []backend{{endpoint: endpoint{ip: ip}, port: port}}
	if inNet(ip, serviceCIDR) || inNet(ip, lbCIDR) || isNodePort(ip, port) {
		if proto == protocolICMP {
			return h, errDropped // kube-proxy has no rule for it
		}
		c, err := clusterNet(ctx)
		if err != nil {
			return h, err
		}
		if to, err = c.backends(clientOf(ctx, src), proto, ip, port, via); err != nil {
			return h, err
		}
	}
	for _, b := range to {
		// the next one if a pod does not answer. Not after a policy: kube-proxy
		// picked this endpoint, and the packet is gone
		if h, err = b.reach(ctx, proto, src); err == nil {
			b.stick()
			break
		} else if errors.Is(err, errDropped) {
			break
		}
	}
	return h, err
}

// reach finds the way from the pod src to b.
func (b backend) reach(ctx context.Context, proto corev1.Protocol, src string) (hop, error) {
	if src != "" { // the policies let a node reach its pods
		if err := checkPolicy(ctx, proto, src, b.ip, b.port); err != nil {
			return hop{}, err
		}
	}
	// a pod in the host network has the address of its node
	host := inNet(b.ip, nodeCIDR)
	if host && (b.pod == nil || b.pod.Kind != "Pod") {
		return b.reachNode(ctx, proto)
	}
	var tp *tabPod
	if !host {
		tp = tabPodByIP(b.ip)
	}
	var pod *corev1.Pod
	if tp == nil {
		_, cs, err := podNetClient()
		if err != nil {
			return hop{}, err
		}
		if b.pod != nil && b.pod.Kind == "Pod" {
			pod, err = cs.CoreV1().Pods(b.pod.Namespace).Get(ctx, b.pod.Name, metav1.GetOptions{})
		} else {
			pod, err = findPod(ctx, cs, b.ip)
		}
		if err != nil {
			return hop{}, err
		}
		tp = tabPodOf(pod)
	}
	if tp != nil {
		switch w := tp.running().(type) {
		case nil:
			return hop{}, fmt.Errorf("dial %s:%d: the pod has not started", b.ip, b.port)
		case *vmPod:
			return hop{vm: w, port: b.port}, nil
		default: // a language model (webllm.go): TCP only
			if proto == corev1.ProtocolTCP {
				c, err := w.dial(int32(b.port))
				return hop{conn: c}, err
			}
		}
	}
	switch proto {
	case corev1.ProtocolTCP:
		c, err := dialPod(podNetCfg, pod, b.port)
		return hop{conn: c}, err
	case protocolICMP:
		return hop{answer: true}, nil
	}
	return hop{}, errNoRoute
}

// reachNode finds the way to a node: to its kubelet, to a pod in its network or
// with a hostPort, or on the address of the control plane to the apiserver (the
// endpoint of the Service kubernetes). Everything else that listens there (etcd)
// is not for pods.
func (b backend) reachNode(ctx context.Context, proto corev1.Protocol) (hop, error) {
	addr := ""
	switch {
	case proto == protocolICMP:
		return hop{answer: true}, nil
	case proto != corev1.ProtocolTCP:
		if v, port := hostPod(proto, b.ip, b.port); v != nil {
			return hop{vm: v, port: port}, nil
		}
		return hop{}, fmt.Errorf("dial udp %s:%d: port unreachable", b.ip, b.port)
	case b.ip == advertiseIP && b.port == 6443:
		addr = "127.0.0.1:6443"
	case b.ip != advertiseIP && b.port == 10250:
		addr = net.JoinHostPort(b.ip, "10250")
		for _, n := range tabNodes() {
			if n.ip == b.ip {
				addr = net.JoinHostPort(b.ip, podKubeletPort)
			}
		}
	default:
		if v, port := hostPod(proto, b.ip, b.port); v != nil {
			return hop{vm: v, port: port}, nil
		}
		return hop{}, fmt.Errorf("dial tcp %s:%d: connect: connection refused", b.ip, b.port)
	}
	c, err := dialLocal(ctx, "tcp", addr)
	return hop{conn: c}, err
}

// recheckUDP asks the VMs to check their UDP flows through Services again
// when a Service with a UDP port changed, or its endpoints. kube-proxy
// deletes the conntrack entries of endpoints that are gone at that point.
// Only VMs that have used such a Service get the message.
func recheckUDP(objs ...any) {
	for _, o := range objs {
		udp := false
		switch o := o.(type) {
		case *corev1.Service:
			udp = slices.ContainsFunc(o.Spec.Ports, func(p corev1.ServicePort) bool { return p.Protocol == corev1.ProtocolUDP })
		case *discoveryv1.EndpointSlice:
			udp = slices.ContainsFunc(o.Ports, func(p discoveryv1.EndpointPort) bool { return ptrOr(p.Protocol, "") == corev1.ProtocolUDP })
		case cache.DeletedFinalStateUnknown:
			udp = true
		}
		if !udp {
			continue
		}
		vmsMu.Lock()
		for v := range vms {
			if v.udp.Load() {
				v.h.Call("recheck")
			}
		}
		vmsMu.Unlock()
		return
	}
}

// hostsFile is /etc/hosts of the pod, as the kubelet writes it.
func (tp *tabPod) hostsFile() string {
	var b strings.Builder
	if tp.spec != nil && tp.spec.HostNetwork {
		b.WriteString("# Kubernetes-managed hosts file (host network).\n" + tp.n.hostsFile())
		b.WriteString(hostAliases(tp.spec.HostAliases))
		return b.String()
	}
	b.WriteString("# Kubernetes-managed hosts file.\n127.0.0.1\tlocalhost\n::1\tlocalhost ip6-localhost ip6-loopback\nfe00::0\tip6-localnet\nfe00::0\tip6-mcastprefix\nfe00::1\tip6-allnodes\nfe00::2\tip6-allrouters\n")
	if tp.spec != nil && tp.spec.Subdomain != "" {
		fmt.Fprintf(&b, "%s\t%s.%s.%s.svc.%s\t%s\n", tp.ip, tp.hostname, tp.spec.Subdomain, tp.namespace, clusterDomain, tp.hostname)
	} else {
		fmt.Fprintf(&b, "%s\t%s\n", tp.ip, tp.hostname)
	}
	if tp.spec != nil {
		b.WriteString(hostAliases(tp.spec.HostAliases))
	}
	return b.String()
}

func hostAliases(aliases []corev1.HostAlias) string {
	if len(aliases) == 0 {
		return ""
	}
	var b strings.Builder
	b.WriteString("\n# Entries added by HostAliases.\n")
	for _, a := range aliases {
		fmt.Fprintf(&b, "%s\t%s\n", a.IP, strings.Join(a.Hostnames, "\t"))
	}
	return b.String()
}

// hostsFile is /etc/hosts of the node.
func (n *tabNode) hostsFile() string {
	return fmt.Sprintf("127.0.0.1\tlocalhost\n::1\tlocalhost ip6-localhost ip6-loopback\n%s\t%s\n", n.ip, n.name)
}

// resolvConf is /etc/resolv.conf of the pod, as the kubelet writes it for its
// DNS policy. Default is the name server of the network card of the VM (the
// gateway), which answers every name with the address that fetch() takes.
func (tp *tabPod) resolvConf() string {
	var servers, searches, options []string
	policy := corev1.DNSClusterFirst
	var cfg *corev1.PodDNSConfig
	if tp.spec != nil {
		cfg = tp.spec.DNSConfig
		if tp.spec.DNSPolicy != "" {
			policy = tp.spec.DNSPolicy
		}
		if policy == corev1.DNSClusterFirst && tp.spec.HostNetwork {
			policy = corev1.DNSDefault
		}
	}
	switch policy {
	case corev1.DNSClusterFirst, corev1.DNSClusterFirstWithHostNet:
		servers = []string{clusterDNSIP}
		searches = []string{tp.namespace + ".svc." + clusterDomain, "svc." + clusterDomain, clusterDomain}
		options = []string{"ndots:5"}
	case corev1.DNSDefault:
		servers = []string{tp.gateway()}
	}
	if cfg != nil {
		servers = append(servers, cfg.Nameservers...)
		searches = append(searches, cfg.Searches...)
		for _, o := range cfg.Options {
			opt := o.Name
			if o.Value != nil {
				opt += ":" + *o.Value
			}
			// a pod option replaces the one of the same name
			options = slices.DeleteFunc(options, func(s string) bool { return strings.SplitN(s, ":", 2)[0] == o.Name })
			options = append(options, opt)
		}
	}
	var b strings.Builder
	if len(searches) > 0 {
		b.WriteString("search " + strings.Join(searches, " ") + "\n")
	}
	for _, s := range servers {
		b.WriteString("nameserver " + s + "\n")
	}
	if len(options) > 0 {
		b.WriteString("options " + strings.Join(options, " ") + "\n")
	}
	return b.String()
}

// dnsIdle is how long a DNS server keeps a TCP connection without a query, as
// CoreDNS does.
const dnsIdle = 10 * time.Second

// serveDNS answers the DNS queries of a TCP connection: each message has its
// length in front (RFC 1035, 4.2.2).
func serveDNS(c net.Conn, resolve func(query []byte) []byte) {
	defer c.Close()
	idle := time.AfterFunc(dnsIdle, func() { c.Close() })
	defer idle.Stop()
	for {
		var size [2]byte
		if _, err := io.ReadFull(c, size[:]); err != nil {
			return
		}
		query := make([]byte, binary.BigEndian.Uint16(size[:]))
		if _, err := io.ReadFull(c, query); err != nil {
			return
		}
		answer := resolve(query)
		if answer == nil || len(answer) > math.MaxUint16 {
			return
		}
		if _, err := c.Write(append(binary.BigEndian.AppendUint16(nil, uint16(len(answer))), answer...)); err != nil {
			return
		}
		idle.Reset(dnsIdle)
	}
}

// clusterDNS answers a DNS query (the message) of a pod in namespace ns, or
// returns nil when it cannot parse it.
func clusterDNS(ns string, query []byte) []byte {
	var p dnsmessage.Parser
	h, err := p.Start(query)
	if err != nil {
		return nil
	}
	q, err := p.Question()
	if err != nil {
		return nil
	}
	rcode, answers, extra := dnsmessage.RCodeNameError, []dnsmessage.Resource(nil), []dnsmessage.Resource(nil)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if c, err := clusterNet(ctx); err != nil {
		rcode = dnsmessage.RCodeServerFailure
	} else {
		rcode, answers, extra = c.lookup(q)
	}
	name := strings.ToLower(q.Name.String())
	authoritative := strings.HasSuffix(name, "."+clusterDomain+".") || strings.HasSuffix(name, ".in-addr.arpa.")
	b := dnsmessage.NewBuilder(make([]byte, 0, 512), dnsmessage.Header{
		ID: h.ID, Response: true, Authoritative: authoritative, RecursionDesired: h.RecursionDesired, RecursionAvailable: true, RCode: rcode,
	})
	b.EnableCompression()
	b.StartQuestions()
	b.Question(q)
	b.StartAnswers()
	for _, r := range answers {
		addResource(&b, r)
	}
	b.StartAdditionals()
	for _, r := range extra {
		addResource(&b, r)
	}
	msg, err := b.Finish()
	if err != nil {
		return nil
	}
	return msg
}

func addResource(b *dnsmessage.Builder, r dnsmessage.Resource) {
	switch body := r.Body.(type) {
	case *dnsmessage.AResource:
		b.AResource(r.Header, *body)
	case *dnsmessage.SRVResource:
		b.SRVResource(r.Header, *body)
	case *dnsmessage.CNAMEResource:
		b.CNAMEResource(r.Header, *body)
	case *dnsmessage.PTRResource:
		b.PTRResource(r.Header, *body)
	}
}

func rrA(name string, ip string) dnsmessage.Resource {
	var a [4]byte
	copy(a[:], net.ParseIP(ip).To4())
	return dnsmessage.Resource{
		Header: dnsmessage.ResourceHeader{Name: dnsmessage.MustNewName(name), Type: dnsmessage.TypeA, Class: dnsmessage.ClassINET, TTL: dnsTTL},
		Body:   &dnsmessage.AResource{A: a},
	}
}

func rrSRV(name string, port int, target string, weight uint16) dnsmessage.Resource {
	return dnsmessage.Resource{
		Header: dnsmessage.ResourceHeader{Name: dnsmessage.MustNewName(name), Type: dnsmessage.TypeSRV, Class: dnsmessage.ClassINET, TTL: dnsTTL},
		Body:   &dnsmessage.SRVResource{Priority: 0, Weight: weight, Port: uint16(port), Target: dnsmessage.MustNewName(target)},
	}
}

func rrName(name string, typ dnsmessage.Type, target string) dnsmessage.Resource {
	h := dnsmessage.ResourceHeader{Name: dnsmessage.MustNewName(name), Type: typ, Class: dnsmessage.ClassINET, TTL: dnsTTL}
	if typ == dnsmessage.TypeCNAME {
		return dnsmessage.Resource{Header: h, Body: &dnsmessage.CNAMEResource{CNAME: dnsmessage.MustNewName(target)}}
	}
	return dnsmessage.Resource{Header: h, Body: &dnsmessage.PTRResource{PTR: dnsmessage.MustNewName(target)}}
}

// dashed is the name of an address in DNS: 10-244-1-2.
func dashed(ip string) string { return strings.ReplaceAll(ip, ".", "-") }

func undashed(s string) string {
	ip := net.ParseIP(strings.ReplaceAll(s, "-", "."))
	if ip == nil || ip.To4() == nil {
		return ""
	}
	return ip.String()
}

// endpointName is the first label of an endpoint of a headless Service.
func endpointName(e endpoint) string {
	if e.hostname != "" {
		return e.hostname
	}
	return dashed(e.ip)
}

// lookup answers q like the kubernetes plugin of CoreDNS: it returns the
// response code, the answers and the additional records.
func (c *clusterCache) lookup(q dnsmessage.Question) (dnsmessage.RCode, []dnsmessage.Resource, []dnsmessage.Resource) {
	name := strings.ToLower(q.Name.String())
	fqdn := name
	name = strings.TrimSuffix(name, ".")
	if strings.HasSuffix(name, ".in-addr.arpa") {
		return c.lookupPTR(q, fqdn, strings.TrimSuffix(name, ".in-addr.arpa"))
	}
	zone := "." + clusterDomain
	if name == clusterDomain || name == "svc"+zone || name == "pod"+zone {
		return dnsmessage.RCodeSuccess, nil, nil
	}
	if !strings.HasSuffix(name, zone) {
		return c.lookupExternal(q, fqdn, name)
	}
	labels := strings.Split(strings.TrimSuffix(name, zone), ".")
	n := len(labels)
	switch {
	// <a-b-c-d>.<ns>.pod.cluster.local
	case n == 3 && labels[2] == "pod":
		ip := undashed(labels[0])
		if ip == "" {
			return dnsmessage.RCodeNameError, nil, nil
		}
		if q.Type == dnsmessage.TypeA {
			return dnsmessage.RCodeSuccess, []dnsmessage.Resource{rrA(fqdn, ip)}, nil
		}
		return dnsmessage.RCodeSuccess, nil, nil
	case n == 2 && (labels[1] == "svc" || labels[1] == "pod"):
		// a namespace: the name exists
		return dnsmessage.RCodeSuccess, nil, nil
	case n < 3 || labels[n-1] != "svc":
		return dnsmessage.RCodeNameError, nil, nil
	}
	ns, svcName := labels[n-2], labels[n-3]
	svc := c.service(ns, svcName)
	if svc == nil {
		return dnsmessage.RCodeNameError, nil, nil
	}
	svcFQDN := svcName + "." + ns + ".svc." + clusterDomain + "."
	headless := svc.Spec.ClusterIP == corev1.ClusterIPNone
	var eps []endpoint
	if headless {
		for _, e := range c.endpoints(svc) {
			if e.ready || svc.Spec.PublishNotReadyAddresses {
				eps = append(eps, e)
			}
		}
	}
	switch n {
	case 3: // <svc>.<ns>.svc
		switch {
		case svc.Spec.Type == corev1.ServiceTypeExternalName:
			target := strings.TrimSuffix(strings.ToLower(svc.Spec.ExternalName), ".") + "."
			ans := []dnsmessage.Resource{rrName(fqdn, dnsmessage.TypeCNAME, target)}
			if q.Type == dnsmessage.TypeA {
				// The stub resolvers of glibc and musl do not ask again for
				// the target. A Service is answered here (one step, so a
				// loop of ExternalNames ends), any other name as
				// lookupExternal does.
				if !strings.HasSuffix(target, zone+".") {
					ans = append(ans, rrA(target, fetchAdapterIP))
				} else if t := strings.Split(strings.TrimSuffix(target, zone+"."), "."); len(t) == 3 && t[2] == "svc" {
					if s := c.service(t[1], t[0]); s != nil && s.Spec.Type != corev1.ServiceTypeExternalName {
						_, more, _ := c.lookup(dnsmessage.Question{Name: dnsmessage.MustNewName(target), Type: dnsmessage.TypeA, Class: q.Class})
						ans = append(ans, more...)
					}
				}
			}
			return dnsmessage.RCodeSuccess, ans, nil
		case q.Type == dnsmessage.TypeA && headless:
			var ans []dnsmessage.Resource
			for _, e := range eps {
				ans = append(ans, rrA(fqdn, e.ip))
			}
			return dnsmessage.RCodeSuccess, ans, nil
		case q.Type == dnsmessage.TypeA:
			if svc.Spec.ClusterIP == "" {
				return dnsmessage.RCodeSuccess, nil, nil
			}
			return dnsmessage.RCodeSuccess, []dnsmessage.Resource{rrA(fqdn, svc.Spec.ClusterIP)}, nil
		case q.Type == dnsmessage.TypeSRV:
			ans, extra := c.srv(svc, eps, fqdn, svcFQDN, "", "")
			return dnsmessage.RCodeSuccess, ans, extra
		}
		return dnsmessage.RCodeSuccess, nil, nil
	case 4: // <endpoint>.<svc>.<ns>.svc
		if !headless {
			return dnsmessage.RCodeNameError, nil, nil
		}
		for _, e := range eps {
			if endpointName(e) == labels[0] {
				if q.Type == dnsmessage.TypeA {
					return dnsmessage.RCodeSuccess, []dnsmessage.Resource{rrA(fqdn, e.ip)}, nil
				}
				return dnsmessage.RCodeSuccess, nil, nil
			}
		}
		return dnsmessage.RCodeNameError, nil, nil
	case 5: // _<port>._<proto>.<svc>.<ns>.svc
		if !strings.HasPrefix(labels[0], "_") || !strings.HasPrefix(labels[1], "_") {
			return dnsmessage.RCodeNameError, nil, nil
		}
		ans, extra := c.srv(svc, eps, fqdn, svcFQDN, labels[0][1:], labels[1][1:])
		if len(ans) == 0 {
			return dnsmessage.RCodeNameError, nil, nil
		}
		if q.Type != dnsmessage.TypeSRV {
			return dnsmessage.RCodeSuccess, nil, nil
		}
		return dnsmessage.RCodeSuccess, ans, extra
	}
	return dnsmessage.RCodeNameError, nil, nil
}

// lookupExternal answers a name outside the cluster domain. There is no
// upstream name server: an A record of fetchAdapterIP stands for every name,
// and HTTP to it goes out through fetch() with the name in the Host header.
// But a name that a pod meant relative to its search domains (db-0.db,
// web.default, kubernetes.default, a single label) does not exist, as with a
// real upstream: the resolver then tries the search domains, as busybox
// nslookup and resolvers with a small ndots do.
func (c *clusterCache) lookupExternal(q dnsmessage.Question, fqdn, name string) (dnsmessage.RCode, []dnsmessage.Resource, []dnsmessage.Resource) {
	labels := strings.Split(name, ".")
	last := labels[len(labels)-1]
	if len(labels) == 1 || last == "svc" || last == "pod" || last == "local" || last == "cluster" {
		return dnsmessage.RCodeNameError, nil, nil
	}
	for _, o := range c.svcs.List() {
		// a namespace (one with a Service), or a Service: <name>.<svc>
		if svc := o.(*corev1.Service); svc.Namespace == last || svc.Name == last {
			return dnsmessage.RCodeNameError, nil, nil
		}
	}
	if q.Type == dnsmessage.TypeA {
		return dnsmessage.RCodeSuccess, []dnsmessage.Resource{rrA(fqdn, fetchAdapterIP)}, nil
	}
	return dnsmessage.RCodeSuccess, nil, nil
}

// srv returns the SRV records of the named ports of svc that match port and
// proto ("" for all), and the A records of their targets.
func (c *clusterCache) srv(svc *corev1.Service, eps []endpoint, fqdn, svcFQDN, port, proto string) (ans, extra []dnsmessage.Resource) {
	for _, sp := range svc.Spec.Ports {
		p := strings.ToLower(string(sp.Protocol))
		if p == "" {
			p = "tcp"
		}
		if sp.Name == "" || (port != "" && port != strings.ToLower(sp.Name)) || (proto != "" && proto != p) {
			continue
		}
		if svc.Spec.ClusterIP != corev1.ClusterIPNone {
			ans = append(ans, rrSRV(fqdn, int(sp.Port), svcFQDN, 100))
			if svc.Spec.ClusterIP != "" {
				extra = append(extra, rrA(svcFQDN, svc.Spec.ClusterIP))
			}
			continue
		}
		w := uint16(100 / max(1, len(eps)))
		for _, e := range eps {
			for _, ep := range e.ports {
				if ep.Port != nil && ptrOr(ep.Name, "") == sp.Name {
					target := endpointName(e) + "." + svcFQDN
					ans = append(ans, rrSRV(fqdn, int(*ep.Port), target, w))
					extra = append(extra, rrA(target, e.ip))
				}
			}
		}
	}
	return ans, extra
}

// lookupPTR answers a reverse lookup of a ClusterIP or of an endpoint of a
// headless Service.
func (c *clusterCache) lookupPTR(q dnsmessage.Question, fqdn, rev string) (dnsmessage.RCode, []dnsmessage.Resource, []dnsmessage.Resource) {
	parts := strings.Split(rev, ".")
	if len(parts) != 4 {
		return dnsmessage.RCodeNameError, nil, nil
	}
	slices.Reverse(parts)
	ip := net.ParseIP(strings.Join(parts, "."))
	if ip == nil || !inClusterNet(ip.String()) {
		return dnsmessage.RCodeNameError, nil, nil
	}
	var target string
	if svc := c.serviceByIP(ip.String()); svc != nil && slices.Contains(svc.Spec.ClusterIPs, ip.String()) {
		target = svc.Name + "." + svc.Namespace + ".svc." + clusterDomain + "."
	} else {
		for _, o := range c.svcs.List() {
			svc := o.(*corev1.Service)
			if svc.Spec.ClusterIP != corev1.ClusterIPNone {
				continue
			}
			for _, e := range c.endpoints(svc) {
				if e.ip == ip.String() {
					target = endpointName(e) + "." + svc.Name + "." + svc.Namespace + ".svc." + clusterDomain + "."
				}
			}
		}
	}
	if target == "" {
		return dnsmessage.RCodeNameError, nil, nil
	}
	if q.Type != dnsmessage.TypePTR {
		return dnsmessage.RCodeSuccess, nil, nil
	}
	return dnsmessage.RCodeSuccess, []dnsmessage.Resource{rrName(fqdn, dnsmessage.TypePTR, target)}, nil
}

// fetchAdapterIP is the address of every name outside the cluster: HTTP to it
// goes out through fetch() (wasmkernel/host/http.mjs).
const fetchAdapterIP = "192.168.87.1"
