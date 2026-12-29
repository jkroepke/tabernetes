package main

import (
	"fmt"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"syscall/js"
	"testing"
)

// The backend of the page: a release and a repository that GitHub refuses to list.
func fakeBackend(t *testing.T) {
	t.Helper()
	fakeGitHub(t, map[string]map[string]string{"main": {
		"README.md":               "read me\n",
		"base/kustomization.yaml": "resources: [cm.yaml]\n",
		"base/cm.yaml":            "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: base\n",
	}})
	l, err := net.Listen("tcp", "127.0.0.1:8097")
	if err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/b/github/", func(w http.ResponseWriter, r *http.Request) {
		if user, password, _ := r.BasicAuth(); user != "me" || password != "p@ss" {
			http.Error(w, "who are you", http.StatusUnauthorized)
			return
		}
		switch p := strings.TrimPrefix(r.URL.EscapedPath(), "/b/github"); p {
		case "/o/r/releases/download/x%2Fv1/cm.yaml", "/o/r/releases/latest/download/cm.yaml":
			if r.Header.Get("X-Mine") != "" {
				t.Error("the backend gets the headers of the visitor")
			}
			fmt.Fprintf(w, "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: release\n")
		case "/repos/o/busy/commits/feat%2Fv1":
			fmt.Fprint(w, `{"sha": "c1", "commit": {"tree": {"sha": "t1"}}}`)
		case "/repos/o/busy/git/trees/t1":
			fmt.Fprint(w, `{"tree": [{"path": "a/b.yaml", "type": "blob", "mode": "100644", "sha": "1", "size": 0}]}`)
		case "/repos/o/busy/commits/none":
			http.Error(w, "GitHub says 422", http.StatusUnprocessableEntity)
		case "/repos/o/busy/commits/limit":
			http.Error(w, "GitHub says 403", http.StatusForbidden)
		default:
			http.NotFound(w, r)
		}
	})
	srv := &http.Server{Handler: mux}
	go srv.Serve(l)
	http.DefaultClient.Transport = viaFetch{} // fakeGitHub puts the old one back
	setGitHubBackend(js.ValueOf("http://me:p%40ss@127.0.0.1:8097/b/github"))
	t.Cleanup(func() {
		setGitHubBackend(js.Undefined())
		srv.Close()
	})
}

func TestGitHubBackend(t *testing.T) {
	fakeBackend(t)
	const release = "https://github.com/o/r/releases/"
	for _, c := range []struct {
		script, want string
		code         int
	}{
		{"curl -s -H 'X-Mine: 1' " + release + "download/x%2Fv1/cm.yaml | head -n 2", "apiVersion: v1\nkind: ConfigMap\n", 0},
		{"wget -qO- " + release + "latest/download/cm.yaml | tail -n 1", "  name: release\n", 0},
		{"git clone -q -b feat/v1 https://github.com/o/busy && ls busy", "a\n", 0},
		{"git clone -q -b none https://github.com/o/busy", "fatal: Remote branch none not found in upstream origin\n", 128},
		{"git clone -q -b limit https://github.com/o/busy 2>&1 | grep -c 'GitHub answers again at'", "1\n", 0},
		// only git clone goes on there, other requests get the answer of GitHub
		{"curl -s -o /dev/null -w '%{http_code}' " + githubAPI + "/repos/o/busy/commits/none", "403", 0},
		// what GitHub answers itself does not go to the backend
		{"git clone -q https://github.com/o/r && cat r/README.md", "read me\n", 0},
	} {
		if got, code := sh(t, c.script); got != c.want || code != c.code {
			t.Errorf("%s\n got %d %q\nwant %d %q", c.script, code, got, c.code, c.want)
		}
	}
}

// A kustomization with a file of a release, and a base in a repository.
func TestKustomizeGitHub(t *testing.T) {
	fakeBackend(t)
	dir := t.TempDir()
	file := "resources:\n- https://github.com/o/r/releases/latest/download/cm.yaml\n- https://github.com/o/r//base?ref=main\n"
	if err := os.WriteFile(filepath.Join(dir, "kustomization.yaml"), []byte(file), 0o644); err != nil {
		t.Fatal(err)
	}
	var stdout, stderr strings.Builder
	if code := runKubectl(t.Context(), []string{"kustomize", dir}, nil, &stdout, &stderr); code != 0 || strings.Count(stdout.String(), "kind: ConfigMap") != 2 {
		t.Errorf("exit code %d, %q, %q", code, stdout.String(), stderr.String())
	}
}

func TestIsRelease(t *testing.T) {
	for raw, want := range map[string]bool{
		"https://github.com/o/r/releases/download/v1/a.yaml":                         true,
		"https://github.com/o/r/releases/download/a/v1/a.yaml":                       true,
		"https://github.com/o/r/releases/latest/download/a.yaml":                     true,
		"https://github.com/o/r/releases/download/../../../../mirror/docker.io/v2/x": false,
		"https://github.com/o/r/releases/download/%2e%2e/%2e%2e/x":                   false,
		"https://github.com/o/r/releases/tag/v1/a":                                   false,
		"https://github.com/o/r/releases/latest":                                     false,
		"https://github.com/o/r":                                                     false,
		"https://gitlab.com/o/r/releases/download/v1/a.yaml":                         false,
		"https://github.com.example.com/o/r/releases/download/v1/a":                  false,
	} {
		if u, _ := url.Parse(raw); isRelease(u) != want {
			t.Errorf("%s: %v", raw, !want)
		}
	}
	// without a backend, everything goes to GitHub
	r, _ := http.NewRequest(http.MethodGet, "https://github.com/o/r/releases/download/v1/a.yaml", nil)
	if viaBackend(r) != nil {
		t.Error("there is no backend")
	}
}
