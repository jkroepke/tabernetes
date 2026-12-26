package main

import (
	"fmt"
	"io"
	"net"
	"net/http"
	"strconv"

	corev1 "k8s.io/api/core/v1"
)

// dialHealthCheck connects to the health check of kube-proxy, on the
// healthCheckNodePort of a Service of the type LoadBalancer with
// externalTrafficPolicy: Local: a load balancer asks there which nodes have an
// endpoint. It returns nil when no Service has the port.
func (c *clusterCache) dialHealthCheck(proto corev1.Protocol, ip string, port int) net.Conn {
	if !isNodePort(ip, port) {
		return nil
	}
	l, _ := c.svcs.ByIndex(byHealthPort, nodePortKey(proto, port))
	if len(l) == 0 {
		return nil
	}
	svc, node := l[0].(*corev1.Service), c.nodeAt(ip)
	client, server := net.Pipe()
	go http.Serve(&onceListener{server}, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		n := 0
		for _, e := range c.endpoints(svc) {
			if e.ready && !e.unproxied && e.node == node {
				n++
			}
		}
		// as pkg/proxy/healthcheck/service_health.go
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("X-Load-Balancing-Endpoint-Weight", strconv.Itoa(n))
		if n == 0 {
			w.WriteHeader(http.StatusServiceUnavailable)
		}
		fmt.Fprintf(w, "{\n\t\"service\": {\n\t\t\"namespace\": %q,\n\t\t\"name\": %q\n\t},\n\t\"localEndpoints\": %d,\n\t\"serviceProxyHealthy\": true\n}", svc.Namespace, svc.Name, n)
	}))
	return client
}

// onceListener is a net.Listener for one connection that is there already.
type onceListener struct{ conn net.Conn }

func (l *onceListener) Accept() (net.Conn, error) {
	c := l.conn
	if c == nil {
		return nil, io.EOF
	}
	l.conn = nil
	return c, nil
}

func (l *onceListener) Close() error   { return nil }
func (l *onceListener) Addr() net.Addr { return &net.TCPAddr{} }
