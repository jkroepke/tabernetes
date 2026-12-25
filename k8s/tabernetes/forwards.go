package main

import (
	"fmt"
	"slices"
	"sync"
	"syscall/js"

	corev1 "k8s.io/api/core/v1"
	clientpf "k8s.io/client-go/tools/portforward"
	"k8s.io/kubectl/pkg/cmd/portforward"
)

// What a browser tab can open: the ports of "kubectl port-forward" while they
// listen, and the ports of the load balancers (loadbalancer.go). The page
// shows each one as a link under the terminal that opens it like
// "proxy <port>" and "proxy <ip>:<port>".

type forward struct {
	ip     string // of the load balancer, empty for localhost
	port   uint16
	target string // pod:port, or namespace/pod:port outside default. The same for a Service, without the port
}

var forwards struct {
	sync.Mutex
	list []*forward
}

func init() { portforward.OnForward = addForwards }

// addForwards adds the ports of a kubectl port-forward. The function that it
// returns takes them away.
func addForwards(namespace, pod string, ports []clientpf.ForwardedPort) func() {
	var mine []*forward
	for _, p := range ports {
		mine = append(mine, &forward{port: p.Local, target: fmt.Sprintf("%s:%d", shortName(namespace, pod), p.Remote)})
	}
	return addToForwards(mine)
}

// addLinks does the same for the TCP ports of svc behind its load balancer.
func addLinks(svc *corev1.Service, ip string) func() {
	var mine []*forward
	for _, p := range svc.Spec.Ports {
		if orTCP(p.Protocol) == corev1.ProtocolTCP {
			mine = append(mine, &forward{ip: ip, port: uint16(p.Port), target: shortName(svc.Namespace, svc.Name)})
		}
	}
	return addToForwards(mine)
}

func shortName(namespace, name string) string {
	if namespace != "" && namespace != "default" {
		return namespace + "/" + name
	}
	return name
}

func addToForwards(mine []*forward) func() {
	forwards.Lock()
	forwards.list = append(forwards.list, mine...)
	forwards.Unlock()
	publishForwards()
	return func() {
		forwards.Lock()
		forwards.list = slices.DeleteFunc(forwards.list, func(f *forward) bool { return slices.Contains(mine, f) })
		forwards.Unlock()
		publishForwards()
	}
}

// publishForwards hands the list to globalThis.tabernetesForwards of the page.
func publishForwards() {
	cb := js.Global().Get("tabernetesForwards")
	if cb.Type() != js.TypeFunction {
		return
	}
	forwards.Lock()
	list := js.Global().Get("Array").New()
	for _, f := range forwards.list {
		o := js.Global().Get("Object").New()
		o.Set("ip", f.ip)
		o.Set("port", int(f.port))
		o.Set("target", f.target)
		list.Call("push", o)
	}
	forwards.Unlock()
	cb.Invoke(list)
}
