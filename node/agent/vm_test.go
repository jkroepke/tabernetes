package main

import (
	"os"
	"path/filepath"
	"testing"
)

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
