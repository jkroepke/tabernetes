package main

import (
	"context"
	"sync"
	"syscall/js"
	"time"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

// The packets between the pods of the browsers (tab nodes) and those of a
// joined node. flannel connects the joined nodes with each other, but the
// kubelet of a tab has none. So the node sends what is for such a pod to its
// default gateway, the worker of its VM (nodeNetwork in ntab/nodenet.ts). That
// asks Go about each flow, like the worker of a pod does (vmPod.outbound), and
// the packets go from worker to worker. In the other direction, reach in
// clusternet.go finds the node.
//
// A node in Docker sends them to its agent, and they come over WebRTC to a router
// in this worker (web/src/nodepods.ts). An agent of an older image cannot do that:
// then the node has no nodeNet, and only TCP gets to its pods, through the kubelet.

// nodeNet is the way of packets to a joined node.
type nodeNet struct {
	name, ip string
	h        js.Value // nodePeer of ctab/links.ts
	dial     js.Func

	mu   sync.Mutex
	cidr string // of its pods, once it is known
}

// setNodeNetwork is called from JS with the peer of a node, or with null when it has none anymore. It returns
// the address of the node, or "" when the node is gone.
func setNodeNetwork(name string, h js.Value) string {
	nodesMu.Lock()
	jn := nodes[name]
	nodesMu.Unlock()
	if h.IsNull() {
		if jn == nil {
			return ""
		}
		jn.setNet(nil)
		return jn.ip
	}
	if jn == nil {
		h.Call("close")
		return ""
	}
	n := &nodeNet{name: name, ip: jn.ip, h: h}
	n.dial = js.FuncOf(func(_ js.Value, a []js.Value) any {
		id, proto, from, ip, port := a[0].Int(), corev1.Protocol(a[1].String()), a[2].String(), a[3].String(), a[4].Int()
		go n.outbound(id, proto, from, ip, port)
		return nil
	})
	h.Set("ondial", n.dial)
	jn.setNet(n)
	return jn.ip
}

// setNet replaces the way to the node. Its connections end with the old one.
func (jn *joinedNode) setNet(n *nodeNet) {
	jn.mu.Lock()
	old := jn.net
	jn.net = n
	jn.mu.Unlock()
	if old != nil {
		old.h.Set("ondial", js.Null())
		old.h.Call("close")
		old.dial.Release()
	}
}

func (jn *joinedNode) network() *nodeNet {
	jn.mu.Lock()
	defer jn.mu.Unlock()
	return jn.net
}

// nodeNetOf returns the way to the node name, or nil.
func nodeNetOf(name string) *nodeNet {
	nodesMu.Lock()
	jn := nodes[name]
	nodesMu.Unlock()
	if jn == nil {
		return nil
	}
	return jn.network()
}

// nodeNetAt returns the way to the node with the address ip, or nil.
func nodeNetAt(ip string) *nodeNet {
	nodesMu.Lock()
	defer nodesMu.Unlock()
	for _, jn := range nodes {
		if jn.ip == ip {
			return jn.network()
		}
	}
	return nil
}

// nodeOfPod returns the node of the pod with the address ip, or "" when the
// informer does not know it (yet).
func nodeOfPod(ip string) string {
	if clusterNetReady() {
		if pod := clusterCacheV.podByIP(ip); pod != nil {
			return pod.Spec.NodeName
		}
	}
	return ""
}

// outbound answers the first packet of a flow of the node. from is the address
// of one of its pods, or its own. The Services are the business of its
// kube-proxy, except for the node ports of the tabs.
func (n *nodeNet) outbound(id int, proto corev1.Protocol, from, ip string, port int) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if !n.owns(ctx, from) {
		n.h.Call("drop", id)
		return
	}
	to, err := route(ctx, proto, from, ip, port, "")
	if err == nil && (to.conn != nil || to.node == n) {
		// The kubelet of a tab has no kernel that could take the packets. And
		// behind a node port of a tab, a pod of the same node would answer
		// the client directly, from an address that it did not ask.
		if to.conn != nil {
			to.conn.Close()
		}
		n.h.Call("refuse", id, false)
		return
	}
	answerFlow(n.h, id, to, err)
}

// owns tells whether from is an address of the node or of its pods: the
// policies for the other pods trust it.
func (n *nodeNet) owns(ctx context.Context, from string) bool {
	return n.learn(ctx) && (from == n.ip || inNet(from, n.cidr))
}

// known is learn for who has no context.
func (n *nodeNet) known() bool {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	return n.learn(ctx)
}

// learn gets the network of the pods of the node, and tells the peer: the other side of a link takes
// packets from its addresses only (podLinks in ctab/links.ts).
func (n *nodeNet) learn(ctx context.Context) bool {
	n.mu.Lock()
	defer n.mu.Unlock()
	if n.cidr != "" {
		return true
	}
	_, cs, err := podNetClient()
	if err != nil {
		return false
	}
	node, err := cs.CoreV1().Nodes().Get(ctx, n.name, metav1.GetOptions{})
	if err != nil || node.Spec.PodCIDR == "" {
		return false
	}
	n.cidr = node.Spec.PodCIDR
	n.h.Set("from", js.ValueOf([]any{n.ip, n.cidr}))
	return true
}
