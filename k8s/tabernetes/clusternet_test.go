package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	corev1 "k8s.io/api/core/v1"
	discoveryv1 "k8s.io/api/discovery/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/tools/cache"
	"k8s.io/utils/ptr"

	"golang.org/x/net/dns/dnsmessage"
)

func testClusterCache(t *testing.T) *clusterCache {
	svcs := cache.NewIndexer(cache.MetaNamespaceKeyFunc, serviceIndexers)
	eps := cache.NewIndexer(cache.MetaNamespaceKeyFunc, cache.Indexers{byService: func(o any) ([]string, error) {
		s := o.(*discoveryv1.EndpointSlice)
		return []string{s.Namespace + "/" + s.Labels[discoveryv1.LabelServiceName]}, nil
	}})
	add := func(i cache.Indexer, o any) {
		if err := i.Add(o); err != nil {
			t.Fatal(err)
		}
	}
	port := func(name string, p int32) corev1.ServicePort {
		return corev1.ServicePort{Name: name, Port: p, Protocol: corev1.ProtocolTCP}
	}
	add(svcs, &corev1.Service{ObjectMeta: metav1.ObjectMeta{Namespace: "default", Name: "web"}, Spec: corev1.ServiceSpec{ClusterIP: "10.96.0.20", ClusterIPs: []string{"10.96.0.20"}, Ports: []corev1.ServicePort{port("http", 8080)}}})
	add(svcs, &corev1.Service{ObjectMeta: metav1.ObjectMeta{Namespace: "default", Name: "db"}, Spec: corev1.ServiceSpec{ClusterIP: "None", ClusterIPs: []string{"None"}, Ports: []corev1.ServicePort{port("http", 80)}}})
	add(svcs, &corev1.Service{ObjectMeta: metav1.ObjectMeta{Namespace: "default", Name: "ext"}, Spec: corev1.ServiceSpec{Type: corev1.ServiceTypeExternalName, ExternalName: "web.default.svc.cluster.local"}})
	add(svcs, &corev1.Service{ObjectMeta: metav1.ObjectMeta{Namespace: "default", Name: "out"}, Spec: corev1.ServiceSpec{Type: corev1.ServiceTypeExternalName, ExternalName: "example.com"}})
	slice := func(svc string, eps ...discoveryv1.Endpoint) *discoveryv1.EndpointSlice {
		return &discoveryv1.EndpointSlice{
			ObjectMeta:  metav1.ObjectMeta{Namespace: "default", Name: svc + "-x", Labels: map[string]string{discoveryv1.LabelServiceName: svc}},
			AddressType: discoveryv1.AddressTypeIPv4,
			Endpoints:   eps,
			Ports:       []discoveryv1.EndpointPort{{Name: ptr.To("http"), Port: ptr.To[int32](80), Protocol: ptr.To(corev1.ProtocolTCP)}},
		}
	}
	add(eps, slice("web", discoveryv1.Endpoint{Addresses: []string{"10.244.1.2"}}, discoveryv1.Endpoint{Addresses: []string{"10.244.1.3"}, Conditions: discoveryv1.EndpointConditions{Ready: ptr.To(false)}}))
	add(eps, slice("db", discoveryv1.Endpoint{Addresses: []string{"10.244.1.5"}, Hostname: ptr.To("db-1")}, discoveryv1.Endpoint{Addresses: []string{"10.244.1.4"}, Hostname: ptr.To("db-0")}))
	metrics := slice("db", discoveryv1.Endpoint{Addresses: []string{"10.244.1.4"}, Hostname: ptr.To("db-0")})
	metrics.Name, metrics.Ports = "db-metrics", []discoveryv1.EndpointPort{{Name: ptr.To("metrics"), Port: ptr.To[int32](9090), Protocol: ptr.To(corev1.ProtocolTCP)}}
	add(eps, metrics)
	return &clusterCache{svcs: svcs, slices: eps}
}

// ask returns the response code and the answers as "TYPE value" strings.
func ask(t *testing.T, c *clusterCache, name string, typ dnsmessage.Type) (dnsmessage.RCode, []string) {
	t.Helper()
	rcode, ans, extra := c.lookup(dnsmessage.Question{Name: dnsmessage.MustNewName(name), Type: typ, Class: dnsmessage.ClassINET})
	var out []string
	for _, r := range append(ans, extra...) {
		switch b := r.Body.(type) {
		case *dnsmessage.AResource:
			out = append(out, "A "+r.Header.Name.String()+" "+strings.Join([]string{itoa(b.A[0]), itoa(b.A[1]), itoa(b.A[2]), itoa(b.A[3])}, "."))
		case *dnsmessage.SRVResource:
			out = append(out, "SRV "+itoa(int(b.Port))+" "+b.Target.String())
		case *dnsmessage.CNAMEResource:
			out = append(out, "CNAME "+b.CNAME.String())
		case *dnsmessage.PTRResource:
			out = append(out, "PTR "+b.PTR.String())
		}
	}
	return rcode, out
}

func itoa[T ~uint8 | ~int](v T) string { return strconv.Itoa(int(v)) }

func mustCIDR(t *testing.T, s string) *net.IPNet {
	_, n, err := net.ParseCIDR(s)
	if err != nil {
		t.Fatal(err)
	}
	return n
}

func TestClusterDNS(t *testing.T) {
	c := testClusterCache(t)
	for _, tc := range []struct {
		name  string
		typ   dnsmessage.Type
		rcode dnsmessage.RCode
		want  []string
	}{
		{"web.default.svc.cluster.local.", dnsmessage.TypeA, dnsmessage.RCodeSuccess, []string{"A web.default.svc.cluster.local. 10.96.0.20"}},
		{"WEB.default.svc.cluster.local.", dnsmessage.TypeA, dnsmessage.RCodeSuccess, []string{"A web.default.svc.cluster.local. 10.96.0.20"}},
		{"web.default.svc.cluster.local.", dnsmessage.TypeAAAA, dnsmessage.RCodeSuccess, nil},
		{"web.other.svc.cluster.local.", dnsmessage.TypeA, dnsmessage.RCodeNameError, nil},
		{"web.default.svc.default.svc.cluster.local.", dnsmessage.TypeA, dnsmessage.RCodeNameError, nil},
		{"example.com.default.svc.cluster.local.", dnsmessage.TypeA, dnsmessage.RCodeNameError, nil},
		// headless: the ready endpoints, and each by its hostname
		{"db.default.svc.cluster.local.", dnsmessage.TypeA, dnsmessage.RCodeSuccess, []string{"A db.default.svc.cluster.local. 10.244.1.4", "A db.default.svc.cluster.local. 10.244.1.5"}},
		{"db-0.db.default.svc.cluster.local.", dnsmessage.TypeA, dnsmessage.RCodeSuccess, []string{"A db-0.db.default.svc.cluster.local. 10.244.1.4"}},
		{"db-2.db.default.svc.cluster.local.", dnsmessage.TypeA, dnsmessage.RCodeNameError, nil},
		{"_http._tcp.db.default.svc.cluster.local.", dnsmessage.TypeSRV, dnsmessage.RCodeSuccess, []string{
			"SRV 80 db-0.db.default.svc.cluster.local.", "SRV 80 db-1.db.default.svc.cluster.local.",
			"A db-0.db.default.svc.cluster.local. 10.244.1.4", "A db-1.db.default.svc.cluster.local. 10.244.1.5"}},
		// a port that one EndpointSlice has and the Service does not
		{"_metrics._tcp.db.default.svc.cluster.local.", dnsmessage.TypeSRV, dnsmessage.RCodeSuccess, []string{"SRV 9090 db-0.db.default.svc.cluster.local.", "A db-0.db.default.svc.cluster.local. 10.244.1.4"}},
		{"_metrics._udp.db.default.svc.cluster.local.", dnsmessage.TypeSRV, dnsmessage.RCodeNameError, nil},
		{"_http._tcp.web.default.svc.cluster.local.", dnsmessage.TypeSRV, dnsmessage.RCodeSuccess, []string{"SRV 8080 web.default.svc.cluster.local.", "A web.default.svc.cluster.local. 10.96.0.20"}},
		{"_http._udp.web.default.svc.cluster.local.", dnsmessage.TypeSRV, dnsmessage.RCodeNameError, nil},
		{"ext.default.svc.cluster.local.", dnsmessage.TypeA, dnsmessage.RCodeSuccess, []string{"CNAME web.default.svc.cluster.local.", "A web.default.svc.cluster.local. 10.96.0.20"}},
		{"out.default.svc.cluster.local.", dnsmessage.TypeA, dnsmessage.RCodeSuccess, []string{"CNAME example.com.", "A example.com. 192.168.87.1"}},
		{"10-244-1-9.default.pod.cluster.local.", dnsmessage.TypeA, dnsmessage.RCodeSuccess, []string{"A 10-244-1-9.default.pod.cluster.local. 10.244.1.9"}},
		{"default.svc.cluster.local.", dnsmessage.TypeA, dnsmessage.RCodeSuccess, nil},
		{"20.0.96.10.in-addr.arpa.", dnsmessage.TypePTR, dnsmessage.RCodeSuccess, []string{"PTR web.default.svc.cluster.local."}},
		{"4.1.244.10.in-addr.arpa.", dnsmessage.TypePTR, dnsmessage.RCodeSuccess, []string{"PTR db-0.db.default.svc.cluster.local."}},
		{"1.1.168.192.in-addr.arpa.", dnsmessage.TypePTR, dnsmessage.RCodeNameError, nil},
		// outside the cluster: fetch() stands for every name, but not for
		// names meant relative to the search domains
		{"example.com.", dnsmessage.TypeA, dnsmessage.RCodeSuccess, []string{"A example.com. 192.168.87.1"}},
		{"example.com.", dnsmessage.TypeAAAA, dnsmessage.RCodeSuccess, nil},
		{"db-0.db.", dnsmessage.TypeA, dnsmessage.RCodeNameError, nil},
		{"web.default.", dnsmessage.TypeA, dnsmessage.RCodeNameError, nil},
		{"_http._tcp.db.", dnsmessage.TypeSRV, dnsmessage.RCodeNameError, nil},
		{"nope.", dnsmessage.TypeA, dnsmessage.RCodeNameError, nil},
	} {
		rcode, got := ask(t, c, tc.name, tc.typ)
		if rcode != tc.rcode || !slices.Equal(got, tc.want) {
			t.Errorf("%s %v: got %v %q, want %v %q", tc.name, tc.typ, rcode, got, tc.rcode, tc.want)
		}
	}
}

func TestCheckHost(t *testing.T) {
	c := testClusterCache(t)
	for host, want := range map[string]string{
		"web":                           "the IP of this one is 10.96.0.20)",
		"web.default":                   "the IP of this one is 10.96.0.20)",
		"web.default.svc.cluster.local": "the IP of this one is 10.96.0.20)",
		"db.default.svc":                "(only pods know the names of Services)",
		"web.other":                     "",
		"example.com":                   "",
	} {
		err := c.checkHost(host)
		if want == "" && err != nil || want != "" && (err == nil || !strings.HasSuffix(err.Error(), want)) {
			t.Errorf("%s: %v, want %q", host, err, want)
		}
	}
}

func TestServiceAddress(t *testing.T) {
	c := testClusterCache(t)
	for _, tc := range []struct {
		host string
		port int
		want string
	}{
		{"web", 80, "10.96.0.20:8080"}, // a URL without a port
		{"web.default", 443, "10.96.0.20:8080"},
		{"web.default.svc", 8080, "10.96.0.20:8080"},
		{"web", 9090, "10.96.0.20:9090"}, // nothing listens there
		{"db", 80, "10.244.1.4:80"},
		{"out", 80, "the Service default/out has no address in the cluster (type ExternalName)"},
	} {
		ip, port, err := c.address(c.serviceNamed(tc.host), tc.port)
		got := ip + ":" + strconv.Itoa(port)
		if err != nil {
			got = err.Error()
		}
		if got != tc.want {
			t.Errorf("%s:%d: %s, want %s", tc.host, tc.port, got, tc.want)
		}
	}
	if got, want := withPrefix(c.serviceNames(), ""), []string{"db", "web"}; !slices.Equal(got, want) {
		t.Errorf("names %q, want %q", got, want)
	}
}

func TestResolvConf(t *testing.T) {
	n := &tabNode{}
	n.podCIDR = mustCIDR(t, "10.244.1.0/24")
	tp := &tabPod{n: n, namespace: "shop", ip: "10.244.1.7", hostname: "db-0", spec: &corev1.PodSpec{Subdomain: "db"}}
	if got, want := tp.resolvConf(), "search shop.svc.cluster.local svc.cluster.local cluster.local\nnameserver 10.96.0.10\noptions ndots:5\n"; got != want {
		t.Errorf("resolv.conf: %q, want %q", got, want)
	}
	if got := tp.hostsFile(); !strings.Contains(got, "10.244.1.7\tdb-0.db.shop.svc.cluster.local\tdb-0\n") {
		t.Errorf("hosts: %q", got)
	}
	tp.spec.DNSPolicy = corev1.DNSDefault
	tp.spec.DNSConfig = &corev1.PodDNSConfig{Options: []corev1.PodDNSConfigOption{{Name: "ndots", Value: ptr.To("2")}}}
	if got, want := tp.resolvConf(), "nameserver 10.244.1.1\noptions ndots:2\n"; got != want {
		t.Errorf("resolv.conf (Default): %q, want %q", got, want)
	}
}

func TestBackends(t *testing.T) {
	c := testClusterCache(t)
	udp, tcp := corev1.ProtocolUDP, corev1.ProtocolTCP
	service := func(name, ip string, ports ...corev1.ServicePort) {
		c.svcs.Add(&corev1.Service{ObjectMeta: metav1.ObjectMeta{Namespace: "default", Name: name}, Spec: corev1.ServiceSpec{ClusterIP: ip, ClusterIPs: []string{ip}, Ports: ports}})
	}
	ep := func(ip string, ready, serving, terminating bool) discoveryv1.Endpoint {
		return discoveryv1.Endpoint{Addresses: []string{ip}, Conditions: discoveryv1.EndpointConditions{Ready: &ready, Serving: &serving, Terminating: &terminating}}
	}
	slice := func(name string, eps ...discoveryv1.Endpoint) {
		c.slices.Add(&discoveryv1.EndpointSlice{
			ObjectMeta:  metav1.ObjectMeta{Namespace: "default", Name: name + "-x", Labels: map[string]string{discoveryv1.LabelServiceName: name}},
			AddressType: discoveryv1.AddressTypeIPv4, Endpoints: eps,
			Ports: []discoveryv1.EndpointPort{{Name: ptr.To("dns"), Port: ptr.To[int32](5353), Protocol: &udp}, {Name: ptr.To("dns-tcp"), Port: ptr.To[int32](5354), Protocol: &tcp}},
		})
	}
	// the same port with both protocols, as kube-dns has it
	service("dns", "10.96.0.30", corev1.ServicePort{Name: "dns", Port: 53, Protocol: udp}, corev1.ServicePort{Name: "dns-tcp", Port: 53, Protocol: tcp})
	slice("dns", ep("10.244.1.6", true, true, false), ep("10.244.2.6", true, true, false), ep("10.244.3.6", false, true, true), ep("10.244.4.6", false, false, false))
	service("ending", "10.96.0.31", corev1.ServicePort{Name: "dns", Port: 53, Protocol: udp})
	slice("ending", ep("10.244.1.7", false, true, true), ep("10.244.1.8", false, false, true))
	service("none", "10.96.0.32", corev1.ServicePort{Name: "dns", Port: 53, Protocol: udp})
	// a load balancer and node ports
	c.svcs.Add(&corev1.Service{
		ObjectMeta: metav1.ObjectMeta{Namespace: "default", Name: "lb"},
		Spec: corev1.ServiceSpec{Type: corev1.ServiceTypeLoadBalancer, ClusterIP: "10.96.0.33", ClusterIPs: []string{"10.96.0.33"}, Ports: []corev1.ServicePort{
			{Name: "dns", Port: 53, Protocol: udp, NodePort: 30053}, {Name: "dns-tcp", Port: 53, Protocol: tcp, NodePort: 30054}}},
		Status: corev1.ServiceStatus{LoadBalancer: *lbStatus("10.0.2.1")},
	})
	slice("lb", ep("10.244.1.9", true, true, false))
	add := func(name, ip string, labels map[string]string, port corev1.ServicePort, external ...string) {
		port.Name = "dns-tcp"
		c.svcs.Add(&corev1.Service{
			ObjectMeta: metav1.ObjectMeta{Namespace: "default", Name: name, Labels: labels},
			Spec:       corev1.ServiceSpec{ClusterIP: ip, ClusterIPs: []string{ip}, ExternalIPs: external, Ports: []corev1.ServicePort{port}},
		})
	}
	add("external", "10.96.0.34", nil, corev1.ServicePort{Port: 53}, "198.51.100.7", "100.80.1.1")
	slice("external", ep("10.244.1.10", true, true, false))
	add("external-80", "10.96.0.35", nil, corev1.ServicePort{Port: 80}, "198.51.100.7")
	slice("external-80", ep("10.244.1.11", true, true, false))
	add("mesh", "10.96.0.36", map[string]string{"service.kubernetes.io/service-proxy-name": "mesh"}, corev1.ServicePort{Port: 53, NodePort: 30056})
	slice("mesh", ep("10.244.1.12", true, true, false))
	add("headless", "10.96.0.37", nil, corev1.ServicePort{Port: 53})
	slice("headless", ep("10.244.1.13", true, true, false))
	hidden, _, _ := c.slices.GetByKey("default/headless-x")
	hidden.(*discoveryv1.EndpointSlice).Labels[corev1.IsHeadlessService] = ""

	for _, tc := range []struct {
		proto corev1.Protocol
		ip    string
		port  int
		via   string
		want  string // sorted, or the error
	}{
		{udp, "10.96.0.30", 53, "", "10.244.1.6:5353 10.244.2.6:5353"},
		{tcp, "10.96.0.30", 53, "", "10.244.1.6:5354 10.244.2.6:5354"},
		// a flow stays with its endpoint while that one serves, also while it ends
		{udp, "10.96.0.30", 53, "10.244.2.6:5353", "10.244.2.6:5353"},
		{udp, "10.96.0.30", 53, "10.244.3.6:5353", "10.244.3.6:5353"},
		{udp, "10.96.0.30", 53, "10.244.4.6:5353", "10.244.1.6:5353 10.244.2.6:5353"},
		{udp, "10.96.0.30", 53, "10.244.9.9:5353", "10.244.1.6:5353 10.244.2.6:5353"},
		{udp, "10.96.0.31", 53, "", "10.244.1.7:5353"},
		{udp, "10.96.0.32", 53, "", "refused"},
		{udp, "10.96.0.30", 54, "", "refused"},
		{udp, "10.96.0.20", 8080, "", "refused"}, // TCP only
		{udp, "10.96.0.99", 53, "", "dropped"},
		{tcp, "10.96.0.99", 53, "", "refused"},
		{udp, "10.0.2.1", 53, "", "10.244.1.9:5353"},
		{tcp, "10.0.2.1", 53, "", "10.244.1.9:5354"},
		{tcp, "10.0.2.1", 54, "", "refused"},
		{tcp, "10.0.2.2", 53, "", "refused"},
		{tcp, "100.80.1.1", 30054, "", "10.244.1.9:5354"},
		{udp, "100.80.0.2", 30053, "", "10.244.1.9:5353"},
		{tcp, "100.80.1.1", 30053, "", "refused"}, // UDP only
		{udp, "100.80.1.1", 30055, "", "refused"},
		// externalIPs, one of them a node, and two Services with the same one
		{tcp, "198.51.100.7", 53, "", "10.244.1.10:5354"},
		{tcp, "198.51.100.7", 80, "", "10.244.1.11:5354"},
		{tcp, "198.51.100.7", 81, "", "refused"},
		{tcp, "100.80.1.1", 53, "", "10.244.1.10:5354"},
		// not for kube-proxy
		{tcp, "10.96.0.36", 53, "", "refused"},
		{tcp, "10.96.0.37", 53, "", "refused"},
		{tcp, "100.80.1.1", 30056, "", "refused"},
	} {
		l, err := c.backends(client{ip: "10.244.1.20", node: "tab-1", pod: true}, tc.proto, tc.ip, tc.port, tc.via)
		var got string
		switch {
		case errors.Is(err, errDropped):
			got = "dropped"
		case err != nil:
			got = "refused"
		default:
			var s []string
			for _, b := range l {
				s = append(s, fmt.Sprintf("%s:%d", b.ip, b.port))
			}
			slices.Sort(s)
			got = strings.Join(s, " ")
		}
		if got != tc.want {
			t.Errorf("%s %s:%d via %q: %s, want %s", tc.proto, tc.ip, tc.port, tc.via, got, tc.want)
		}
	}
}

// TestServicePolicies: which endpoints a client gets with the traffic policies,
// the source ranges and the affinity of a Service.
func TestRoutePing(t *testing.T) {
	// what a ping has in place of a port is its id. flannel masquerades the pods of a real
	// node with a random one, so it may look like a node port
	for _, id := range []int{1, 30000, 31234, 32767} {
		if h, err := route(t.Context(), protocolICMP, "", "100.80.1.7", id, ""); err != nil || !h.answer {
			t.Errorf("a ping of a node with the id %d: %+v, %v", id, h, err)
		}
	}
	for _, ip := range []string{"10.96.0.20", "10.0.2.1"} {
		if h, err := route(t.Context(), protocolICMP, "", ip, 1, ""); !errors.Is(err, errDropped) {
			t.Errorf("a ping of the Service address %s: %+v, %v", ip, h, err)
		}
	}
}

func TestServicePolicies(t *testing.T) {
	c := testClusterCache(t)
	c.nodeAt = func(ip string) string {
		return map[string]string{"100.80.1.1": "tab-1", "100.80.1.2": "tab-2", "100.80.0.2": "node-1"}[ip]
	}
	local, extLocal := corev1.ServiceInternalTrafficPolicyLocal, corev1.ServiceExternalTrafficPolicyLocal
	service := func(name, ip, lb string, change func(*corev1.ServiceSpec)) {
		svc := &corev1.Service{
			ObjectMeta: metav1.ObjectMeta{Namespace: "default", Name: name, UID: types.UID(name)},
			Spec:       corev1.ServiceSpec{ClusterIP: ip, ClusterIPs: []string{ip}, Ports: []corev1.ServicePort{{Port: 80, NodePort: 30080 + int32(len(c.svcs.List()))}}},
			Status:     corev1.ServiceStatus{LoadBalancer: *lbStatus(lb)},
		}
		change(&svc.Spec)
		c.svcs.Add(svc)
	}
	ep := func(ip, node string, forNodes ...string) discoveryv1.Endpoint {
		e := discoveryv1.Endpoint{Addresses: []string{ip}, NodeName: &node}
		if len(forNodes) > 0 {
			e.Hints = &discoveryv1.EndpointHints{}
			for _, n := range forNodes {
				e.Hints.ForNodes = append(e.Hints.ForNodes, discoveryv1.ForNode{Name: n})
			}
		}
		return e
	}
	slice := func(name string, eps ...discoveryv1.Endpoint) {
		c.slices.Add(&discoveryv1.EndpointSlice{
			ObjectMeta:  metav1.ObjectMeta{Namespace: "default", Name: name + "-x", Labels: map[string]string{discoveryv1.LabelServiceName: name}},
			AddressType: discoveryv1.AddressTypeIPv4, Endpoints: eps,
			Ports: []discoveryv1.EndpointPort{{Name: ptr.To(""), Port: ptr.To[int32](8080)}},
		})
	}
	ports := map[string]int{}
	add := func(name, ip, lb string, change func(*corev1.ServiceSpec), eps ...discoveryv1.Endpoint) {
		ports[name] = 30080 + len(c.svcs.List())
		service(name, ip, lb, change)
		slice(name, eps...)
	}
	add("local", "10.96.1.1", "10.0.2.1", func(s *corev1.ServiceSpec) { s.InternalTrafficPolicy, s.ExternalTrafficPolicy = &local, extLocal }, ep("10.244.1.6", "tab-1"), ep("10.244.1.7", "tab-1"), ep("10.244.5.6", "node-1"))
	add("ranges", "10.96.1.2", "10.0.2.2", func(s *corev1.ServiceSpec) { s.LoadBalancerSourceRanges = []string{"10.244.1.0/24", " 100.80.1.2/32"} }, ep("10.244.1.8", "tab-1"))
	add("near", "10.96.1.3", "10.0.2.3", func(*corev1.ServiceSpec) {}, ep("10.244.1.9", "tab-1", "tab-1"), ep("10.244.2.9", "tab-2", "tab-2"))
	add("half", "10.96.1.4", "10.0.2.4", func(*corev1.ServiceSpec) {}, ep("10.244.1.10", "tab-1", "tab-1"), ep("10.244.2.10", "tab-2"))
	add("empty", "10.96.1.5", "10.0.2.5", func(s *corev1.ServiceSpec) {
		s.InternalTrafficPolicy = &local
		s.LoadBalancerSourceRanges = []string{"192.0.2.0/24"}
	})

	pod := func(ip, node string) client { return client{ip: ip, node: node, pod: true} }
	term := func(ip, node string) client { return client{ip: ip, node: node} }
	all := "10.244.1.6 10.244.1.7 10.244.5.6"
	for _, tc := range []struct {
		from client
		ip   string
		port int
		want string
	}{
		{pod("10.244.1.20", "tab-1"), "10.96.1.1", 80, "10.244.1.6 10.244.1.7"},
		{pod("10.244.2.20", "tab-2"), "10.96.1.1", 80, "dropped"},
		{term("100.80.1.1", "tab-1"), "10.96.1.1", 80, "10.244.1.6 10.244.1.7"},
		{client{}, "10.96.1.1", 80, all}, // a webhook of the API server
		{pod("10.244.2.20", "tab-2"), "10.0.2.1", 80, all},
		{term("100.80.1.2", "tab-2"), "10.0.2.1", 80, all},
		{pod("10.244.2.20", "tab-2"), "100.80.1.2", ports["local"], all},
		{pod("10.244.2.20", "tab-2"), "100.80.1.1", ports["local"], "10.244.1.6 10.244.1.7"},
		{pod("10.244.1.20", "tab-1"), "100.80.1.2", ports["local"], "dropped"},
		{term("100.80.1.2", "tab-2"), "100.80.1.1", ports["local"], "10.244.1.6 10.244.1.7"},
		{term("100.80.1.1", "tab-1"), "100.80.0.2", ports["local"], "10.244.5.6"},
		{term("100.80.1.1", "tab-1"), "100.80.1.2", ports["local"], "dropped"},
		{pod("10.244.1.20", "tab-1"), "10.0.2.2", 80, "10.244.1.8"},
		{pod("10.244.2.20", "tab-2"), "10.0.2.2", 80, "dropped"},
		{term("100.80.1.2", "tab-2"), "10.0.2.2", 80, "10.244.1.8"},
		{term("100.80.1.1", "tab-1"), "10.0.2.2", 80, "dropped"},
		{client{}, "10.0.2.2", 80, "10.244.1.8"},
		{pod("10.244.2.20", "tab-2"), "10.96.1.2", 80, "10.244.1.8"}, // only the load balancer
		{pod("10.244.2.20", "tab-2"), "100.80.1.1", ports["ranges"], "10.244.1.8"},
		{pod("10.244.2.20", "tab-2"), "10.96.1.3", 80, "10.244.2.9"},
		{pod("10.244.3.20", "tab-3"), "10.96.1.3", 80, "10.244.1.9 10.244.2.9"},
		{pod("10.244.2.20", "tab-2"), "10.96.1.4", 80, "10.244.1.10 10.244.2.10"},
		{pod("10.244.1.20", "tab-1"), "10.96.1.5", 80, "refused"},
		{pod("10.244.1.20", "tab-1"), "10.0.2.5", 80, "refused"},
	} {
		l, err := c.backends(tc.from, corev1.ProtocolTCP, tc.ip, tc.port, "")
		got := "refused"
		if errors.Is(err, errDropped) {
			got = "dropped"
		} else if err == nil {
			var ips []string
			for _, b := range l {
				ips = append(ips, b.ip)
			}
			slices.Sort(ips)
			got = strings.Join(ips, " ")
		}
		if got != tc.want {
			t.Errorf("%+v to %s:%d: %s, want %s", tc.from, tc.ip, tc.port, got, tc.want)
		}
	}
}

func TestSessionAffinity(t *testing.T) {
	c := testClusterCache(t)
	svc := &corev1.Service{
		ObjectMeta: metav1.ObjectMeta{Namespace: "default", Name: "sticky", UID: "sticky"},
		Spec: corev1.ServiceSpec{ClusterIP: "10.96.1.9", ClusterIPs: []string{"10.96.1.9"}, Ports: []corev1.ServicePort{{Port: 80}}, SessionAffinity: corev1.ServiceAffinityClientIP,
			SessionAffinityConfig: &corev1.SessionAffinityConfig{ClientIP: &corev1.ClientIPConfig{TimeoutSeconds: ptr.To[int32](1)}}},
	}
	c.svcs.Add(svc)
	eps := func(ips ...string) {
		s := &discoveryv1.EndpointSlice{
			ObjectMeta:  metav1.ObjectMeta{Namespace: "default", Name: "sticky-x", Labels: map[string]string{discoveryv1.LabelServiceName: "sticky"}},
			AddressType: discoveryv1.AddressTypeIPv4, Ports: []discoveryv1.EndpointPort{{Name: ptr.To(""), Port: ptr.To[int32](8080)}},
		}
		for _, ip := range ips {
			s.Endpoints = append(s.Endpoints, discoveryv1.Endpoint{Addresses: []string{ip}})
		}
		c.slices.Update(s)
	}
	first := func(ip string) backend {
		t.Helper()
		l, err := c.backends(client{ip: ip, pod: true}, corev1.ProtocolTCP, "10.96.1.9", 80, "")
		if err != nil {
			t.Fatal(err)
		}
		return l[0]
	}
	ips := []string{"10.244.1.1", "10.244.1.2", "10.244.1.3", "10.244.1.4"}
	eps(ips...)
	b := first("10.244.9.1")
	b.stick()
	other := map[string]bool{}
	for range 100 {
		if got := first("10.244.9.1"); got.ip != b.ip {
			t.Fatalf("went to %s, then to %s", b.ip, got.ip)
		}
		other[first("10.244.9.2").ip] = true
	}
	if len(other) != len(ips) {
		t.Errorf("a client without a connection yet: %v", other)
	}
	// the endpoint is gone
	eps(slices.DeleteFunc(slices.Clone(ips), func(ip string) bool { return ip == b.ip })...)
	if got := first("10.244.9.1"); got.ip == b.ip {
		t.Errorf("went to %s, which is gone", got.ip)
	}
	eps(ips...)
	// the timeout
	time.Sleep(1100 * time.Millisecond)
	other = map[string]bool{}
	for range 100 {
		other[first("10.244.9.1").ip] = true
	}
	if len(other) != len(ips) {
		t.Errorf("after the timeout: %v", other)
	}
}

func TestServeDNS(t *testing.T) {
	client, server := net.Pipe()
	done := make(chan struct{})
	go func() {
		defer close(done)
		serveDNS(server, func(q []byte) []byte {
			if string(q) == "bad" {
				return nil
			}
			return append([]byte("re: "), q...)
		})
	}()
	client.SetDeadline(time.Now().Add(5 * time.Second))
	// two queries at once, one after the other, and one that is no query
	go client.Write([]byte("\x00\x01a\x00\x02bc\x00\x03bad"))
	got, err := io.ReadAll(client)
	if want := "\x00\x05re: a\x00\x06re: bc"; err != nil || string(got) != want {
		t.Errorf("%q, %v, want %q", got, err, want)
	}
	<-done
}

// TestHealthCheckNodePort: a load balancer asks each node whether it has an
// endpoint of a Service with externalTrafficPolicy: Local.
func TestHealthCheckNodePort(t *testing.T) {
	c := testClusterCache(t)
	c.nodeAt = func(ip string) string { return map[string]string{"100.80.1.1": "tab-1", "100.80.1.2": "tab-2"}[ip] }
	c.svcs.Add(&corev1.Service{ObjectMeta: metav1.ObjectMeta{Namespace: "default", Name: "lb"}, Spec: corev1.ServiceSpec{HealthCheckNodePort: 30100}})
	no := false
	c.slices.Add(&discoveryv1.EndpointSlice{
		ObjectMeta:  metav1.ObjectMeta{Namespace: "default", Name: "lb-x", Labels: map[string]string{discoveryv1.LabelServiceName: "lb"}},
		AddressType: discoveryv1.AddressTypeIPv4,
		Endpoints: []discoveryv1.Endpoint{
			{Addresses: []string{"10.244.1.6"}, NodeName: ptr.To("tab-1")},
			{Addresses: []string{"10.244.1.7"}, NodeName: ptr.To("tab-1")},
			{Addresses: []string{"10.244.2.6"}, NodeName: ptr.To("tab-2"), Conditions: discoveryv1.EndpointConditions{Ready: &no}},
		},
	})
	for _, tc := range []struct {
		ip     string
		status int
		weight string
	}{{"100.80.1.1", 200, "2"}, {"100.80.1.2", 503, "0"}} {
		client := &http.Client{Transport: &http.Transport{DialContext: func(context.Context, string, string) (net.Conn, error) {
			return c.dialHealthCheck(corev1.ProtocolTCP, tc.ip, 30100), nil
		}}}
		resp, err := client.Get("http://" + tc.ip + ":30100/healthz")
		if err != nil {
			t.Fatal(err)
		}
		body, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		if want := "\"localEndpoints\": " + tc.weight; resp.StatusCode != tc.status || resp.Header.Get("X-Load-Balancing-Endpoint-Weight") != tc.weight || !strings.Contains(string(body), want) {
			t.Errorf("%s: %s %v %s", tc.ip, resp.Status, resp.Header, body)
		}
	}
	if conn := c.dialHealthCheck(corev1.ProtocolTCP, "100.80.1.1", 30101); conn != nil {
		t.Error("a port without a Service answers")
	}
}
