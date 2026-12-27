package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestHoldFile(t *testing.T) {
	path := filepath.Join(t.TempDir(), "etc", "config.yaml")
	for range 2 { // the second time there is a file already
		release, err := holdFile(path, "kind: A\n")
		if err != nil {
			t.Fatal(err)
		}
		got := make(chan string)
		f, err := os.Open(path)
		if err != nil {
			t.Fatal(err)
		}
		go func() {
			b := make([]byte, 100)
			n, err := f.Read(b)
			if err != nil {
				t.Error(err)
			}
			if m, err := f.Read(b[n:]); m != 0 || err == nil {
				t.Errorf("no end behind the content: %d, %v", m, err)
			}
			got <- string(b[:n])
		}()
		if err := release(); err != nil {
			t.Fatal(err)
		}
		if s := <-got; s != "kind: A\n" {
			t.Errorf("who waited got %q", s)
		}
		f.Close()
		if b, err := os.ReadFile(path); err != nil || string(b) != "kind: A\n" {
			t.Errorf("behind that %q, %v", b, err)
		}
		if s, err := os.Lstat(path); err != nil || !s.Mode().IsRegular() {
			t.Errorf("not a file: %v, %v", s, err)
		}
	}
}
