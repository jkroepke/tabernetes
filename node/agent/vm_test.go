package main

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

func TestWaitReady(t *testing.T) {
	event := func(kind, ready, cidr string) string {
		return `{"type":"` + kind + `","object":{"kind":"Node","spec":{` + cidr + `},"status":{"conditions":[{"type":"DiskPressure","status":"True"},{"type":"Ready","status":"` + ready + `"}]}}}`
	}
	const cidr = `"podCIDR":"10.244.1.0/24"`
	for _, c := range []struct {
		name   string
		status int
		events []string
		ok     bool
		cidrs  int
	}{
		{"a node that gets Ready", 200, []string{event("ADDED", "False", ""), event("MODIFIED", "Unknown", cidr), event("MODIFIED", "True", cidr)}, true, 2},
		{"the watch ends before", 200, []string{event("ADDED", "False", cidr)}, false, 1},
		{"an error in the watch", 200, []string{`{"type":"ERROR","object":{"kind":"Status","status":"Failure"}}`}, false, 0},
		{"no rights", 403, []string{`{"kind":"Status","status":"Failure"}`}, false, 0},
	} {
		s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(c.status)
			for _, e := range c.events {
				fmt.Fprintln(w, e)
				w.(http.Flusher).Flush()
			}
			if c.ok {
				<-r.Context().Done() // the watch goes on
			}
		}))
		cidrs := 0
		err := waitReady(t.Context(), s.Client(), s.URL, func(got string) {
			if cidrs++; got != "10.244.1.0/24" {
				t.Errorf("%s: pod CIDR %q", c.name, got)
			}
		})
		if (err == nil) != c.ok || cidrs != c.cidrs {
			t.Errorf("%s: %v, %d times a pod CIDR", c.name, err, cidrs)
		}
		s.Close()
	}
}

func TestWriteMirrors(t *testing.T) {
	dir := t.TempDir()
	if err := writeMirrors(dir, "http://127.0.0.1:1234", []string{"docker.io", "ghcr.io"}); err != nil {
		t.Fatal(err)
	}
	b, err := os.ReadFile(filepath.Join(dir, "ghcr.io", "hosts.toml"))
	if err != nil {
		t.Fatal(err)
	}
	// the images of the node image first
	want := "[host.\"http://127.0.0.1:1234\"]\n  capabilities = [\"pull\", \"resolve\"]\n" +
		"[host.\"http://ghcr.io\"]\n  capabilities = [\"pull\", \"resolve\"]\n"
	if string(b) != want {
		t.Errorf("got %q, want %q", b, want)
	}
	if _, err := os.Stat(filepath.Join(dir, "docker.io", "hosts.toml")); err != nil {
		t.Error(err)
	}
	for _, r := range []string{"", "../x", "a/b", ".."} {
		if writeMirrors(dir, "http://127.0.0.1:1234", []string{r}) == nil {
			t.Errorf("%q must fail", r)
		}
	}
}

func TestLinkLate(t *testing.T) {
	root, page := t.TempDir(), &testPage{}
	if err := os.MkdirAll(filepath.Join(root, "usr/local/bin"), 0o755); err != nil {
		t.Fatal(err)
	}
	for range 2 { // the second time it is there
		linkLate(t.Context(), page, func(number, dir string) error {
			if number != "7" || dir != filepath.Join(root, "run/tabernetes/image") {
				t.Errorf("mount %s at %s", number, dir)
			}
			_, err := os.Stat(dir)
			return err
		}, root)
	}
	for _, program := range []string{"/usr/local/bin/crictl", "/usr/local/bin/runc"} {
		if to, err := os.Readlink(root + program); err != nil || to != "/run/tabernetes/image"+program {
			t.Error(to, err)
		}
	}
	if len(page.mounts) != 2 || page.mounts[0] != "late" {
		t.Error(page.mounts)
	}
}

// The image was complete before the start: there is nothing to mount.
func TestLinkLateComplete(t *testing.T) {
	root, page := t.TempDir(), &testPage{}
	if err := writeFile(filepath.Join(root, "usr/local/bin/runc"), "", 0o755); err != nil {
		t.Fatal(err)
	}
	linkLate(t.Context(), page, func(string, string) error {
		t.Error("mounted")
		return nil
	}, root)
	if len(page.mounts) != 0 {
		t.Error(page.mounts)
	}
}
