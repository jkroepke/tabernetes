package main

import (
	"io"
	"net/http"
	"os"
	"runtime"
	"slices"
	"strings"
	"syscall/js"
	"testing"

	"mvdan.cc/sh/v3/interp"
)

func TestHelm(t *testing.T) {
	const chart = "export HOME=$PWD; helm create web > /dev/null; "
	for _, c := range []struct {
		script, want string
		code         int
	}{
		{"helm version --template '{{.Version}}'", os.Getenv("HELM_VERSION"), 0},
		{"helm env HELM_BIN", "helm\n", 0},
		{"HELM_NAMESPACE=shop helm env HELM_NAMESPACE", "shop\n", 0},
		{chart + "helm lint web | tail -1", "1 chart(s) linted, 0 chart(s) failed\n", 0},
		{chart + "echo replicaCount: 7 | helm template x web -f - | grep replicas:", "  replicas: 7\n", 0},
		{chart + "helm package web > /dev/null; helm show chart web-0.1.0.tgz | grep ^name", "name: web\n", 0},
		// template methods, which the linker would drop (engine/methods.go)
		{chart + `echo hello > web/hi.txt; echo '{{ .Files.Get "hi.txt" }}{{ .Capabilities.APIVersions.Has "v1" }} {{ (semver "1.2.3").Minor }}' > web/templates/NOTES.txt; ` +
			"helm install x web --dry-run=client | tail -2", "hello\ntrue 2\n", 0},
		// a schema: the metaschemas are compiled on the first use
		{chart + `echo '{"$schema": "https://json-schema.org/draft/2020-12/schema", "type": "object", "properties": {"replicaCount": {"type": "integer"}}}' > web/values.schema.json; ` +
			"helm template x web --set replicaCount=many 2>&1 | grep replicaCount", "- at '/replicaCount': got string, want integer\n", 0},
		{"helm template x ./nothing 2>&1", "Error: path \"./nothing\" not found\n", 1},
		{"helm nothing 2>&1 | head -1", "Error: unknown command \"nothing\" for \"helm\"\n", 0},
		{"helm help | head -1", "The Kubernetes package manager\n", 0},
	} {
		out, code := sh(t, c.script)
		if strings.TrimSpace(out) != strings.TrimSpace(c.want) || code != c.code {
			t.Errorf("%s: %q, exit code %d, want %q, %d", c.script, out, code, c.want, c.code)
		}
	}
}

// helm runs in the process of the control plane, like kubectl.
func TestHelmLeavesNoMemory(t *testing.T) {
	live := func() int64 {
		runtime.GC()
		runtime.GC()
		var m runtime.MemStats
		runtime.ReadMemStats(&m)
		return int64(m.HeapAlloc)
	}
	sh(t, "helm env")
	before := live()
	sh(t, "for i in 1 2 3 4 5 6 7 8 9 10; do helm env > /dev/null; done")
	if grown := live() - before; grown > 1<<20 {
		t.Errorf("10 helm left %d KiB", grown>>10)
	}
}

func TestCompleteHelm(t *testing.T) {
	r, err := interp.New(interp.Dir(t.TempDir()))
	if err != nil {
		t.Fatal(err)
	}
	s := &shell{runner: r}
	if c := s.complete("he", nil); !slices.Contains(c.items, "helm") {
		t.Errorf("he: %q", c.items)
	}
	if c := s.complete("helm up", nil); !slices.Equal(c.items, []string{"upgrade"}) {
		t.Errorf("helm up: %q", c.items)
	}
	if c := s.complete("helm install --create", nil); !slices.Equal(c.items, []string{"--create-namespace"}) {
		t.Errorf("helm install --create: %q", c.items)
	}
}

func TestChartRegistryMirror(t *testing.T) {
	mirrors := js.Global().Get("JSON").Call("parse", `{
		"docker.io": "https://hub.example.com/",
		"ghcr.io": "https://me:p%40ss@mirror.example.com/ghcr.io",
		"quay.io": {"url": "https://quay.example.com", "headers": {"X-Token": "abc"}}}`)
	for _, c := range []struct {
		mirrors               js.Value
		domain, url, key, val string
	}{
		{mirrors, "docker.io", "https://hub.example.com/", "", ""},
		{mirrors, "ghcr.io", "https://me:p%40ss@mirror.example.com/ghcr.io", "Authorization", "Basic bWU6cEBzcw=="},
		{mirrors, "quay.io", "https://quay.example.com", "X-Token", "abc"},
		{mirrors, "gcr.io", "", "", ""},
		{js.ValueOf("https://hub.example.com"), "docker.io", "https://hub.example.com", "", ""},
		{js.ValueOf("https://hub.example.com"), "ghcr.io", "", "", ""},
		{js.Undefined(), "docker.io", "", "", ""},
	} {
		u, headers, err := chartRegistry{c.mirrors}.mirror(c.domain)
		if err != nil {
			t.Errorf("%s: %v", c.domain, err)
			continue
		}
		got := ""
		if u != nil {
			got = u.String()
		}
		if got != c.url || headers[c.key] != c.val {
			t.Errorf("%s: %q with %v, want %q with %s: %s", c.domain, got, headers, c.url, c.key, c.val)
		}
	}
}

// A chart repository in the cluster is no request of the page.
func TestChartRepositoryInTheCluster(t *testing.T) {
	r, _ := http.NewRequest(http.MethodGet, "http://127.0.0.1:1/index.yaml", nil)
	resp, err := chartRepository{}.RoundTrip(r)
	if err == nil {
		io.Copy(io.Discard, resp.Body)
		t.Fatal("no error of a closed port")
	}
	if strings.Contains(err.Error(), "CORS") {
		t.Errorf("a request in the cluster went to fetch: %v", err)
	}
}
