package main

import (
	"encoding/json"
	"testing"

	networkingv1 "k8s.io/api/networking/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

func TestProxyURL(t *testing.T) {
	for target, want := range map[string]string{
		"8080":                      "http://localhost:8080/a?b",
		"10.0.2.1:80":               "http://10.0.2.1/a?b",
		"https:10.0.2.1:443":        "https://10.0.2.1/a?b",
		"https:8443":                "https://localhost:8443/a?b",
		"https:web.example.com:444": "https://web.example.com:444/a?b",
	} {
		if got := proxyURL(target, "/a?b"); got != want {
			t.Errorf("%s: %s, want %s", target, got, want)
		}
	}
}

func TestIngressFor(t *testing.T) {
	ing := func(name string, hosts ...string) networkingv1.Ingress {
		i := networkingv1.Ingress{ObjectMeta: metav1.ObjectMeta{Name: name}}
		for _, h := range hosts {
			i.Spec.Rules = append(i.Spec.Rules, networkingv1.IngressRule{Host: h})
		}
		return i
	}
	l := []networkingv1.Ingress{ing("any", "*.example.com"), ing("web", "x.example.com", "web.example.com"), ing("all", "")}
	for host, want := range map[string]string{"web.example.com": "web", "other.example.com": "any", "a.b.example.com": "", "example.com": ""} {
		got := ""
		if i := ingressFor(l, host); i != nil {
			got = i.Name
		}
		if got != want {
			t.Errorf("%s: %q, want %q", host, got, want)
		}
	}
}

func TestGatewayFor(t *testing.T) {
	var routes []httpRoute
	var gateways []gateway
	for in, out := range map[string]any{
		`[{"metadata": {"name": "web", "namespace": "a"}, "spec": {"parentRefs": [{"name": "one"}], "hostnames": ["web.example.com"]}},
		  {"metadata": {"name": "any", "namespace": "a"}, "spec": {"parentRefs": [{"name": "two", "namespace": "b"}], "hostnames": ["*.example.com"]}},
		  {"metadata": {"name": "sub", "namespace": "a"}, "spec": {"parentRefs": [{"name": "one"}], "hostnames": ["*.sub.example.com"]}},
		  {"metadata": {"name": "listener", "namespace": "b"}, "spec": {"parentRefs": [{"kind": "Service", "name": "one"}, {"kind": "Gateway", "name": "two"}]}},
		  {"metadata": {"name": "gone", "namespace": "a"}, "spec": {"parentRefs": [{"name": "gone"}], "hostnames": ["gone.test"]}}]`: &routes,
		`[{"metadata": {"name": "one", "namespace": "a"}, "spec": {"listeners": [{"name": "http"}]}},
		  {"metadata": {"name": "two", "namespace": "b"}, "spec": {"listeners": [{"name": "http"}, {"name": "shop", "hostname": "shop.test"}]}}]`: &gateways,
	} {
		if err := json.Unmarshal([]byte(in), out); err != nil {
			t.Fatal(err)
		}
	}
	for host, want := range map[string]string{
		"web.example.com": "one", "other.example.com": "two", "a.b.example.com": "two", "x.sub.example.com": "one",
		"example.com": "", "shop.test": "two", "gone.test": "", "one.test": "",
	} {
		got := ""
		if g := gatewayFor(routes, gateways, host); g != nil {
			got = g.Metadata.Name
		}
		if got != want {
			t.Errorf("%s: %q, want %q", host, got, want)
		}
	}
}
