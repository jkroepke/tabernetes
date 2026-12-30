package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"maps"
	"net"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/util/httpstream"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/clientcmd"
	"k8s.io/client-go/tools/portforward"
	"k8s.io/client-go/transport/spdy"
)

// The terminal, the API server and the browser tabs of proxy are not in the pod
// network: they run in the Wasm or in front of it, the pods run on the tab nodes
// and on nodes from join. wget 10.244.0.2 still reaches a pod. The addresses of
// Services and the node ports go where they go for a pod (route in
// clusternet.go).

var (
	podNetOnce sync.Once
	podNetCfg  *rest.Config
	podNetCS   *kubernetes.Clientset
	podNetErr  error
)

func podNetClient() (*rest.Config, *kubernetes.Clientset, error) {
	podNetOnce.Do(func() { podNetCfg, podNetCS, podNetErr = newPodNetClient(p("admin.kubeconfig")) })
	return podNetCfg, podNetCS, podNetErr
}

func newPodNetClient(kubeconfig string) (*rest.Config, *kubernetes.Clientset, error) {
	cfg, err := clientcmd.BuildConfigFromFlags("", kubeconfig)
	if err != nil {
		return nil, nil, err
	}
	cfg.UserAgent = "tabernetes/wget"
	// The limits of kubectl. With those of client-go (5 per second), connections to
	// pods that the informer does not know yet wait.
	cfg.QPS, cfg.Burst = 50, 300
	cs, err := kubernetes.NewForConfig(cfg)
	return cfg, cs, err
}

// inNet tells whether ip is in cidr.
func inNet(ip, cidr string) bool {
	addr := net.ParseIP(ip)
	_, n, err := net.ParseCIDR(cidr)
	return addr != nil && err == nil && n.Contains(addr)
}

// inClusterNet tells whether host is an address of a pod or a Service.
func inClusterNet(host string) bool {
	return inNet(host, clusterCIDR) || inNet(host, serviceCIDR) || inNet(host, lbCIDR) || isOtherIP(host)
}

// isNodePort tells whether port of host is one that kube-apiserver gives to
// Services of the type NodePort, on a node.
func isNodePort(host string, port int) bool {
	return port >= 30000 && port <= 32767 && inNet(host, nodeCIDR)
}

// dialCluster connects to addr, an address of a pod, a Service or a node. It
// comes from the gateway of the pod, like from the node.
func dialCluster(ctx context.Context, _ string, addr string) (net.Conn, error) {
	host, portStr, err := net.SplitHostPort(addr)
	if err != nil {
		return nil, err
	}
	port, err := strconv.Atoi(portStr)
	if err != nil {
		return nil, err
	}
	h, err := route(ctx, corev1.ProtocolTCP, "", host, port, "")
	if err != nil {
		return nil, err
	}
	if h.vm != nil {
		return h.vm.dial(int32(h.port))
	}
	return h.conn, nil
}

// dialFromAPIServer connects kube-apiserver to a pod or a Service: a webhook,
// an aggregated API like the one of metrics-server, kubectl get --raw with
// /proxy/. A pod with hostNetwork has the address of its node.
func dialFromAPIServer(ctx context.Context, network, addr string) (net.Conn, error) {
	if host, port, err := net.SplitHostPort(addr); err == nil {
		if inClusterNet(host) {
			return dialCluster(ctx, network, addr)
		}
		if p, err := strconv.Atoi(port); err == nil && port != "10250" {
			if v, p := hostPod(corev1.ProtocolTCP, host, p); v != nil {
				return v.dial(int32(p))
			}
		}
	}
	return (&net.Dialer{}).DialContext(ctx, network, addr)
}

// The pods of the tab nodes run in this process (the shared worker, or the
// tab without one). A connection to one of them goes straight to its VM,
// not through the port-forward of the apiserver: that path costs two TLS
// connections, SPDY and a WebSocket in Go, and a list of pods per
// connection. Pods on joined nodes still take it from here; the pods of the
// tabs reach those of join --here directly (nodenet.go).

// tabNodes returns the nodes of the open tabs.
func tabNodes() []*tabNode {
	sessionsMu.Lock()
	defer sessionsMu.Unlock()
	var out []*tabNode
	for _, s := range sessions {
		s.nodeMu.Lock()
		if s.node != nil {
			out = append(out, s.node)
		}
		s.nodeMu.Unlock()
	}
	return out
}

// tabNodeByIP returns the node of an open tab with the address ip, or nil.
func tabNodeByIP(ip string) *tabNode {
	for _, n := range tabNodes() {
		if n.ip == ip {
			return n
		}
	}
	return nil
}

// nodeNameAt returns the name of the node with the address ip, or "".
func nodeNameAt(ip string) string {
	if n := tabNodeByIP(ip); n != nil {
		return n.name
	}
	if name := joinedNodeAt(ip); name != "" {
		return name
	}
	_, cs, err := podNetClient()
	if err != nil {
		return ""
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	l, err := cs.CoreV1().Nodes().List(ctx, metav1.ListOptions{})
	if err != nil {
		return ""
	}
	for _, n := range l.Items {
		if slices.ContainsFunc(n.Status.Addresses, func(a corev1.NodeAddress) bool { return a.Address == ip }) {
			return n.Name
		}
	}
	return ""
}

// joinedNodeAt returns the name of the joined node with the address ip, or "". A
// node that joined before a reload, and did not come back yet, is not there.
func joinedNodeAt(ip string) string {
	nodesMu.Lock()
	defer nodesMu.Unlock()
	for name, jn := range nodes {
		if jn.ip == ip {
			return name
		}
	}
	return ""
}

// tabPodByIP returns the tab pod with the pod IP ip, or nil.
func tabPodByIP(ip string) *tabPod {
	for _, n := range tabNodes() {
		n.mu.Lock()
		var found *tabPod
		for _, tp := range n.pods {
			// a pod in the host network has the IP of the node
			if tp.ip == ip && ip != n.ip {
				found = tp
				break
			}
		}
		n.mu.Unlock()
		if found != nil {
			return found
		}
	}
	return nil
}

// hostPod returns the pod that has port on the tab node with the address ip, and
// its own port: one with this hostPort, else one in the host network. Those do
// not share a network here as they would on a node: each has its own VM with the
// address of the node.
func hostPod(proto corev1.Protocol, ip string, port int) (*vmPod, int) {
	var shared []*vmPod
	for _, n := range tabNodes() {
		if n.ip != ip {
			continue
		}
		n.mu.Lock()
		pods := slices.Collect(maps.Values(n.pods))
		n.mu.Unlock()
		for _, tp := range pods {
			v, _ := tp.running().(*vmPod)
			if v == nil {
				continue
			}
			for _, c := range tp.ctrs {
				for _, p := range c.spec.Ports {
					if int(p.HostPort) == port && orTCP(p.Protocol) == proto && onHostIP(p.HostIP, ip) {
						return v, int(p.ContainerPort)
					}
				}
			}
			if tp.spec.HostNetwork {
				shared = append(shared, v)
			}
		}
	}
	if len(shared) > 1 && proto == corev1.ProtocolTCP {
		// which one listens?
		for _, v := range shared {
			if c, err := v.dial(int32(port)); err == nil {
				c.Close()
				return v, port
			}
		}
		return nil, 0
	}
	if len(shared) == 0 {
		return nil, 0
	}
	return shared[0], port
}

// onHostIP says whether a hostPort with this hostIP is open on the address ip of
// the node. One on 127.0.0.1 is for the node itself.
func onHostIP(hostIP, ip string) bool {
	return hostIP == "" || hostIP == "0.0.0.0" || hostIP == "::" || hostIP == ip
}

// tabPodOf returns pod when it runs on the node of a tab, or nil.
func tabPodOf(pod *corev1.Pod) *tabPod {
	for _, n := range tabNodes() {
		if n.name != pod.Spec.NodeName {
			continue
		}
		n.mu.Lock()
		tp := n.pods[pod.UID]
		n.mu.Unlock()
		if tp != nil {
			return tp
		}
	}
	return nil
}

// findPod finds the running pod with the pod IP ip.
func findPod(ctx context.Context, cs *kubernetes.Clientset, ip string) (*corev1.Pod, error) {
	if pod := knownPod(ip); pod != nil {
		return pod, nil
	}
	pods, err := cs.CoreV1().Pods("").List(ctx, metav1.ListOptions{FieldSelector: "status.podIP=" + ip})
	if err != nil {
		return nil, err
	}
	for i := range pods.Items {
		if p := &pods.Items[i]; p.Status.Phase == corev1.PodRunning && !p.Spec.HostNetwork {
			return p, nil
		}
	}
	return nil, fmt.Errorf("dial tcp %s: connect: %w (no running pod has this IP)", ip, errNoRoute)
}

// knownPod returns the running pod with an IP that the informer knows, or nil.
// Every new connection to a pod on a node with Docker needs the pod, and every
// packet of a UDP flow that goes nowhere: too often for the API server.
func knownPod(ip string) *corev1.Pod {
	if !clusterNetReady() {
		return nil
	}
	if p := clusterCacheV.podByIP(ip); p != nil && p.Status.Phase == corev1.PodRunning {
		return p
	}
	return nil
}

func ptrOr[T any](p *T, def T) T {
	if p == nil {
		return def
	}
	return *p
}

// dialPod opens one port-forward stream to port of pod.
func dialPod(cfg *rest.Config, pod *corev1.Pod, port int) (net.Conn, error) {
	u, err := url.Parse(cfg.Host)
	if err != nil {
		return nil, err
	}
	u.Path = fmt.Sprintf("/api/v1/namespaces/%s/pods/%s/portforward", pod.Namespace, pod.Name)
	transport, upgrader, err := spdy.RoundTripperFor(cfg)
	if err != nil {
		return nil, err
	}
	// as kubectl port-forward does: SPDY over a WebSocket, else SPDY
	var dialer httpstream.Dialer = spdy.NewDialer(upgrader, &http.Client{Transport: transport}, http.MethodPost, u)
	if ws, err := portforward.NewSPDYOverWebsocketDialer(u, cfg); err == nil {
		dialer = portforward.NewFallbackDialer(ws, dialer, func(err error) bool {
			return httpstream.IsUpgradeFailure(err) || httpstream.IsHTTPSProxyError(err)
		})
	}
	sc, _, err := dialer.Dial(portforward.PortForwardProtocolV1Name)
	if err != nil {
		return nil, err
	}
	headers := http.Header{}
	headers.Set(corev1.StreamType, corev1.StreamTypeError)
	headers.Set(corev1.PortHeader, strconv.Itoa(port))
	headers.Set(corev1.PortForwardRequestIDHeader, "0")
	errStream, err := sc.CreateStream(headers)
	if err != nil {
		sc.Close()
		return nil, err
	}
	errStream.Close()
	headers.Set(corev1.StreamType, corev1.StreamTypeData)
	data, err := sc.CreateStream(headers)
	if err != nil {
		sc.Close()
		return nil, err
	}
	c := &podConn{sc: sc, data: data, addr: &net.TCPAddr{IP: net.ParseIP(pod.Status.PodIP), Port: port}, errDone: make(chan struct{})}
	// The kubelet reports a failed connect (nothing listens) on the error
	// stream, and closes the data stream, often before that.
	go func() {
		defer close(c.errDone)
		msg, _ := io.ReadAll(errStream)
		if m := strings.TrimSpace(string(msg)); m != "" {
			// "error forwarding port 80 to pod ...: dial tcp ...": the
			// dial error is what a direct connection would say
			if i := strings.LastIndex(m, "dial tcp "); i >= 0 {
				m = m[i:]
			}
			c.mu.Lock()
			c.remoteErr = errors.New(m)
			c.mu.Unlock()
			data.Reset()
		}
	}()
	return c, nil
}

// podConn is a net.Conn over the data stream of a port-forward.
type podConn struct {
	sc        httpstream.Connection
	data      httpstream.Stream
	addr      net.Addr
	mu        sync.Mutex
	remoteErr error
	errDone   chan struct{}
	closeOnce sync.Once
}

func (c *podConn) Read(b []byte) (int, error) {
	n, err := c.data.Read(b)
	if err != nil {
		select {
		case <-c.errDone:
		case <-time.After(2 * time.Second):
		}
		c.mu.Lock()
		if c.remoteErr != nil {
			err = c.remoteErr
		}
		c.mu.Unlock()
	}
	return n, err
}

func (c *podConn) Write(b []byte) (int, error) { return c.data.Write(b) }

// CloseWrite ends the data stream for writing (a FIN); the pod may still send.
func (c *podConn) CloseWrite() error { return c.data.Close() }

func (c *podConn) Close() error {
	c.closeOnce.Do(func() {
		c.data.Close()
		c.sc.Close()
	})
	return nil
}

func (c *podConn) LocalAddr() net.Addr                { return &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1)} }
func (c *podConn) RemoteAddr() net.Addr               { return c.addr }
func (c *podConn) SetDeadline(t time.Time) error      { return nil }
func (c *podConn) SetReadDeadline(t time.Time) error  { return nil }
func (c *podConn) SetWriteDeadline(t time.Time) error { return nil }
