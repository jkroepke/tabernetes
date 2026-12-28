package main

import (
	"context"
	"slices"
	"testing"

	"golang.org/x/net/dns/dnsmessage"
)

func TestIsExternalName(t *testing.T) {
	for name, want := range map[string]bool{
		"example.com.":                           true,
		"Example.COM.":                           true,
		"app.dev.":                               true,
		"1.1.1.1.in-addr.arpa.":                  true,
		"20.0.96.10.in-addr.arpa.":               false, // a Service
		"4.1.244.10.in-addr.arpa.":               false, // a pod
		"1.0.80.100.in-addr.arpa.":               false, // a node
		"x.in-addr.arpa.":                        false,
		"web.":                                   false,
		"web.default.svc.":                       false,
		"web.default.svc.cluster.local.":         false,
		"example.com.default.svc.cluster.local.": false,
		"printer.local.":                         false,
	} {
		if got := isExternalName(name); got != want {
			t.Errorf("%s: %v, want %v", name, got, want)
		}
	}
}

func TestRealAddresses(t *testing.T) {
	c := testClusterCache(t)
	var asked []string
	up := func(_ context.Context, query []byte) []byte {
		var m dnsmessage.Message
		if err := m.Unpack(query); err != nil {
			t.Fatal(err)
		}
		asked = append(asked, m.Questions[0].Name.String())
		m.Response = true
		m.Answers = []dnsmessage.Resource{rrName("example.com.", dnsmessage.TypeCNAME, "cdn.example.net."), rrA("cdn.example.net.", "203.0.113.7"), rrA("cdn.example.net.", "203.0.113.8")}
		b, err := m.Pack()
		if err != nil {
			t.Fatal(err)
		}
		return b
	}
	_, ans, _ := c.lookup(dnsmessage.Question{Name: dnsmessage.MustNewName("out.default.svc.cluster.local."), Type: dnsmessage.TypeA, Class: dnsmessage.ClassINET})
	got := realAddresses(t.Context(), up, ans)
	want := []dnsmessage.Resource{rrName("out.default.svc.cluster.local.", dnsmessage.TypeCNAME, "example.com."), rrA("example.com.", "203.0.113.7"), rrA("example.com.", "203.0.113.8")}
	if !slices.EqualFunc(got, want, func(a, b dnsmessage.Resource) bool { return a.GoString() == b.GoString() }) {
		t.Errorf("got %v, want %v", got, want)
	}
	if !slices.Equal(asked, []string{"example.com."}) {
		t.Errorf("asked for %q", asked)
	}
	// the server does not answer
	if got := realAddresses(t.Context(), func(context.Context, []byte) []byte { return nil }, ans); len(got) != 1 {
		t.Errorf("without an answer: %v", got)
	}
}
