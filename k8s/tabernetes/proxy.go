package main

import (
	"bytes"
	"context"
	"crypto/tls"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/cookiejar"
	"strconv"
	"strings"
	"syscall/js"
	"time"

	networkingv1 "k8s.io/api/networking/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

// proxyClient sends the requests of the proxy command (web/src/proxy.js) to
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
	Timeout:       proxyTimeout,
	CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	Jar:           proxyCookies(),
}

func proxyCookies() http.CookieJar {
	jar, _ := cookiejar.New(nil) // fails only with options
	return jar
}

// dialProxy connects to localhost, an address of the cluster or the host of an
// Ingress.
func dialProxy(ctx context.Context, network, addr string) (net.Conn, error) {
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return nil, err
	}
	if !inWasm(host) {
		if net.ParseIP(host) != nil {
			return nil, fmt.Errorf("%s is not an address of the cluster", host)
		}
		if host, err = ingressAddress(ctx, host); err != nil {
			return nil, err
		}
	}
	return dialWasm(ctx, network, net.JoinHostPort(host, port))
}

// ingressAddress returns the address of the Ingress for host. That is what a
// DNS entry does outside of the browser.
func ingressAddress(ctx context.Context, host string) (string, error) {
	_, cs, err := podNetClient()
	if err != nil {
		return "", err
	}
	l, err := cs.NetworkingV1().Ingresses("").List(ctx, metav1.ListOptions{})
	if err != nil {
		return "", err
	}
	ing := ingressFor(l.Items, host)
	if ing == nil {
		return "", fmt.Errorf("no Ingress has the host %s", host)
	}
	for _, in := range ing.Status.LoadBalancer.Ingress {
		if in.IP != "" {
			return in.IP, nil
		}
	}
	return "", fmt.Errorf("the Ingress %s/%s has no address yet (its controller gives it one)", ing.Namespace, ing.Name)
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

// proxyURL returns the URL of a target of web/src/proxy.js: a port of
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

// proxyJS backs tabernetes.proxy(target, method, path, headers, body): it returns
// a Promise of {status, statusText, headers: [name, value][], body: Uint8Array}.
func proxyJS(a []js.Value) js.Value {
	target, method, path := js.Global().Get("String").Invoke(a[0]).String(), a[1].String(), a[2].String()
	header := http.Header{}
	for i := range a[3].Length() {
		kv := a[3].Index(i)
		if k := kv.Index(0).String(); !hopHeaders[strings.ToLower(k)] {
			header.Add(k, kv.Index(1).String())
		}
	}
	var body []byte
	if len(a) > 4 && a[4].Truthy() {
		body = make([]byte, a[4].Length())
		js.CopyBytesToGo(body, a[4])
	}
	return promise(func() (any, error) {
		req, err := http.NewRequest(method, proxyURL(target, path), bytes.NewReader(body))
		if err != nil {
			return nil, err
		}
		req.Header = header
		resp, err := proxyClient.Do(req)
		if err != nil {
			if _, aerr := strconv.Atoi(target); aerr == nil {
				return nil, fmt.Errorf("nothing answers on localhost:%s (kubectl port-forward ... %s:<pod port> &): %v", target, target, err)
			}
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
		headers := []any{}
		for k, vs := range resp.Header {
			if hopHeaders[strings.ToLower(k)] {
				continue
			}
			for _, v := range vs {
				headers = append(headers, []any{k, v})
			}
		}
		arr := js.Global().Get("Uint8Array").New(len(b))
		js.CopyBytesToJS(arr, b)
		statusText, _ := strings.CutPrefix(resp.Status, fmt.Sprintf("%d ", resp.StatusCode))
		return map[string]any{
			"status":     resp.StatusCode,
			"statusText": statusText,
			"headers":    headers,
			"body":       arr,
		}, nil
	})
}
