package main

import (
	"cmp"
	"context"
	"crypto/tls"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/cookiejar"
	"slices"
	"strconv"
	"strings"
	"syscall/js"
	"time"

	networkingv1 "k8s.io/api/networking/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes"
)

// proxyClient sends the requests of the proxy command (web/src/proxy.ts) to
// localhost in the in-process network, where kubectl port-forward listens, or
// to an address of the cluster. Redirects go back to the browser tab, which
// keeps them inside the proxy. It takes every certificate, like a visitor who
// goes on after the warning of the browser: the connection stays in the page.
// It keeps the cookies, because a browser takes none from a service worker.
var proxyClient = &http.Client{
	Transport: &http.Transport{
		DialContext:       dialProxy,
		DisableKeepAlives: true,
		TLSClientConfig:   &tls.Config{InsecureSkipVerify: true}, // #nosec G402
	},
	CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	Jar:           proxyCookies(),
}

func proxyCookies() http.CookieJar {
	jar, _ := cookiejar.New(nil) // fails only with options
	return jar
}

// dialProxy connects to localhost, an address of the cluster, the host of an
// Ingress or an HTTPRoute, or a Service.
func dialProxy(ctx context.Context, network, addr string) (net.Conn, error) {
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return nil, err
	}
	if !inWasm(host) {
		if net.ParseIP(host) != nil {
			return nil, fmt.Errorf("%s is not an address of the cluster", host)
		}
		if host, port, err = hostAddress(ctx, host, port); err != nil {
			return nil, err
		}
	}
	return dialWasm(ctx, network, net.JoinHostPort(host, port))
}

// hostAddress returns the address of the Ingress or of the Gateway for host,
// which is what a DNS entry does outside of the browser, or of the Service with
// that name.
func hostAddress(ctx context.Context, host, port string) (string, string, error) {
	_, cs, err := podNetClient()
	if err != nil {
		return "", "", err
	}
	r, err := routes.get(ctx, cs)
	if err != nil {
		return "", "", err
	}
	if ing := ingressFor(r.ingresses, host); ing != nil {
		for _, in := range ing.Status.LoadBalancer.Ingress {
			if in.IP != "" {
				return in.IP, port, nil
			}
		}
		return "", "", fmt.Errorf("the Ingress %s/%s has no address yet (its controller gives it one)", ing.Namespace, ing.Name)
	}
	if ip, err := r.gatewayAddress(host); ip != "" || err != nil {
		return ip, port, err
	}
	c, err := clusterNet(ctx)
	if err != nil {
		return "", "", err
	}
	svc := c.serviceNamed(host)
	if svc == nil {
		return "", "", fmt.Errorf("no Ingress, HTTPRoute or Service has the name %s", host)
	}
	n, _ := strconv.Atoi(port)
	ip, n, err := c.address(svc, n)
	return ip, strconv.Itoa(n), err
}

// ingressFor returns the Ingress with a rule for host. A wildcard stands for
// one label, and the exact host comes first.
func ingressFor(l []networkingv1.Ingress, host string) *networkingv1.Ingress {
	names := []string{host}
	if _, domain, ok := strings.Cut(host, "."); ok {
		names = append(names, "*."+domain)
	}
	for _, name := range names {
		for i := range l {
			for _, r := range l[i].Spec.Rules {
				if r.Host == name {
					return &l[i]
				}
			}
		}
	}
	return nil
}

// httpRoute and gateway are what gatewayAddress reads of the Gateway API. Its
// types are not in Kubernetes, the cluster has them once somebody installs the
// CRDs.
type httpRoute struct {
	Metadata metav1.ObjectMeta `json:"metadata"`
	Spec     struct {
		ParentRefs []struct {
			Kind      string `json:"kind"`
			Namespace string `json:"namespace"`
			Name      string `json:"name"`
		} `json:"parentRefs"`
		Hostnames []string `json:"hostnames"`
	} `json:"spec"`
}

type gateway struct {
	Metadata metav1.ObjectMeta `json:"metadata"`
	Spec     struct {
		Listeners []struct {
			Hostname string `json:"hostname"`
		} `json:"listeners"`
	} `json:"spec"`
	Status struct {
		Addresses []struct {
			Value string `json:"value"`
		} `json:"addresses"`
	} `json:"status"`
}

// clusterRoutes is what the cluster has for the names of hosts.
type clusterRoutes struct {
	ingresses []networkingv1.Ingress
	http      []httpRoute
	gateways  []gateway
}

// routeCache keeps the clusterRoutes until somebody writes one of them. Each connection
// of the proxy asks for them, and a page has dozens: three requests each time ran into
// the limit of the client (50 per second).
type routeCache struct {
	one chan struct{} // holds a token while one connection reads them for all
	got *clusterRoutes
	rev int64
}

var routes = newRouteCache()

// routesWritten tells the revision of the last write of an Ingress, a CRD or an object of
// the Gateway API (etcdshim). Without it, in tests, nothing is kept.
var routesWritten func() int64

func newRouteCache() *routeCache { return &routeCache{one: make(chan struct{}, 1)} }

func (c *routeCache) get(ctx context.Context, cs kubernetes.Interface) (*clusterRoutes, error) {
	select {
	case c.one <- struct{}{}:
		defer func() { <-c.one }()
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	rev := int64(-1)
	if routesWritten != nil {
		rev = routesWritten() // before the read: a write meanwhile makes the next one read again
	}
	if c.got != nil && rev >= 0 && c.rev == rev {
		return c.got, nil
	}
	got, err := readRoutes(ctx, cs)
	if err != nil {
		return nil, err
	}
	c.got, c.rev = got, rev
	return got, nil
}

func readRoutes(ctx context.Context, cs kubernetes.Interface) (*clusterRoutes, error) {
	l, err := cs.NetworkingV1().Ingresses("").List(ctx, metav1.ListOptions{})
	if err != nil {
		return nil, err
	}
	var routes struct {
		Items []httpRoute `json:"items"`
	}
	var gateways struct {
		Items []gateway `json:"items"`
	}
	for resource, into := range map[string]any{"httproutes": &routes, "gateways": &gateways} {
		b, err := cs.CoreV1().RESTClient().Get().AbsPath("/apis/gateway.networking.k8s.io/v1", resource).DoRaw(ctx)
		if apierrors.IsNotFound(err) {
			continue // no CRDs
		}
		if err == nil {
			err = json.Unmarshal(b, into)
		}
		if err != nil {
			return nil, err
		}
	}
	return &clusterRoutes{ingresses: l.Items, http: routes.Items, gateways: gateways.Items}, nil
}

// gatewayAddress returns the address of the Gateway with an HTTPRoute for host,
// or "" without one.
func (r *clusterRoutes) gatewayAddress(host string) (string, error) {
	gw := gatewayFor(r.http, r.gateways, host)
	if gw == nil {
		return "", nil
	}
	for _, a := range gw.Status.Addresses {
		if net.ParseIP(a.Value) != nil {
			return a.Value, nil
		}
	}
	return "", fmt.Errorf("the Gateway %s/%s has no address (its controller gives it one)", gw.Metadata.Namespace, gw.Metadata.Name)
}

// gatewayFor returns the Gateway of the HTTPRoute with the most specific
// hostname for host. A route without hostnames has the ones of its Gateway,
// and a wildcard stands for one or more labels, unlike in an Ingress.
func gatewayFor(routes []httpRoute, gateways []gateway, host string) *gateway {
	var found *gateway
	best := 0
	for _, r := range routes {
		for _, ref := range r.Spec.ParentRefs {
			if ref.Kind != "" && ref.Kind != "Gateway" {
				continue
			}
			ns := cmp.Or(ref.Namespace, r.Metadata.Namespace)
			i := slices.IndexFunc(gateways, func(g gateway) bool { return g.Metadata.Namespace == ns && g.Metadata.Name == ref.Name })
			if i < 0 {
				continue
			}
			names := r.Spec.Hostnames
			if len(names) == 0 {
				for _, l := range gateways[i].Spec.Listeners {
					names = append(names, l.Hostname)
				}
			}
			for _, name := range names {
				specific := 0
				if name == host {
					specific = len(name) + 1 // before *.<the same length>
				} else if domain, ok := strings.CutPrefix(name, "*"); ok && strings.HasSuffix(host, domain) {
					specific = len(name)
				}
				if specific > best {
					found, best = &gateways[i], specific
				}
			}
		}
	}
	return found
}

// proxyURL returns the URL of a target of web/src/proxy.ts: a port of
// localhost, <host>:<port> or https:<host>:<port>.
func proxyURL(target, path string) string {
	scheme := "http"
	if t, ok := strings.CutPrefix(target, "https:"); ok {
		scheme, target = "https", t
	}
	host, port, ok := strings.Cut(target, ":")
	if !ok {
		host, port = "localhost", target
	}
	if scheme == "http" && port == "80" || scheme == "https" && port == "443" {
		// as a browser does: it is the Host header, too
		return scheme + "://" + host + path
	}
	return scheme + "://" + host + ":" + port + path
}

// proxyTimeout is below the timeout of the service worker (sw.js). A model in
// a tab may need minutes for an answer on the chat page of llm.
const proxyTimeout = 290 * time.Second

const proxyMaxBody = 64 << 20

// hopHeaders are not forwarded. Without Accept-Encoding the transport asks
// for gzip itself and unpacks it: a service worker response must not be
// compressed.
var hopHeaders = map[string]bool{
	"accept-encoding": true, "connection": true, "content-length": true, "host": true,
	"keep-alive": true, "te": true, "trailer": true, "transfer-encoding": true, "upgrade": true,
}

// proxyJS backs tabernetes.proxy(target, method, path, headers, body), for the
// fetch of the npm package: it returns a Promise of {status, statusText,
// headers: [name, value][], body: Uint8Array}. See proxyport.go for the pages.
func proxyJS(a []js.Value) js.Value {
	target, method, path, header := js.Global().Get("String").Invoke(a[0]).String(), a[1].String(), a[2].String(), headerOf(a[3])
	var body []byte
	if len(a) > 4 {
		body = bytesOf(a[4])
	}
	return promise(func() (any, error) {
		ctx, cancel := context.WithTimeout(context.Background(), proxyTimeout)
		defer cancel()
		resp, err := proxyDo(ctx, method, target, path, header, body)
		if err != nil {
			return nil, err
		}
		defer resp.Body.Close()
		b, err := io.ReadAll(io.LimitReader(resp.Body, proxyMaxBody+1))
		if err != nil {
			return nil, err
		}
		if len(b) > proxyMaxBody {
			return nil, fmt.Errorf("response larger than %d MiB", proxyMaxBody>>20)
		}
		arr := js.Global().Get("Uint8Array").New(len(b))
		js.CopyBytesToJS(arr, b)
		answer := responseJS(resp)
		answer["body"] = arr
		return answer, nil
	})
}
