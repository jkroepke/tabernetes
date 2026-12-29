package main

import (
	"encoding/json"
	"io"
	"net"
	"net/http"
	"strings"
	"testing"
	"time"
)

// The page gets an answer in messages, at most mirrorWindow ahead of what it has read.
func TestServeMirror(t *testing.T) {
	body := strings.Repeat("0123456789abcdef", (mirrorWindow+1<<20)/16)
	h := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/quay.io/v2/a/b/blobs/broken" {
			_, _ = io.WriteString(w, "ab")
			panic(http.ErrAbortHandler)
		}
		if r.URL.Path != "/quay.io/v2/a/b/blobs/x" || r.Header.Get("Accept") != "c" {
			t.Errorf("got %s %v", r.URL, r.Header)
		}
		w.Header().Set("Docker-Content-Digest", "d")
		_, _ = io.Copy(w, strings.NewReader(body))
	})
	m := &mesh{ctx: t.Context(), mirror: h}
	ask := func(url string) (net.Conn, chan struct{}) {
		page, agent := net.Pipe() // each Write is a message, as on a data channel
		page.SetDeadline(time.Now().Add(5 * time.Second))
		done := make(chan struct{})
		go func() { m.serveMirror(agent); close(done) }()
		b, _ := json.Marshal(map[string]any{"url": url, "headers": map[string]string{"Accept": "c"}})
		if _, err := page.Write(b); err != nil {
			t.Fatal(err)
		}
		return page, done
	}

	page, done := ask("https://quay.io/v2/a/b/blobs/x")
	buf := make([]byte, 64<<10)
	n, err := page.Read(buf)
	if want := `{"headers":{"Docker-Content-Digest":"d"},"status":200}`; err != nil || buf[0] != mirrorHead || string(buf[1:n]) != want {
		t.Fatalf("got %q, %v", buf[:n], err)
	}
	var got strings.Builder
	for got.Len() < mirrorWindow {
		if n, err = page.Read(buf); err != nil || buf[0] != mirrorData {
			t.Fatalf("got type %d, %v", buf[0], err)
		}
		got.Write(buf[1:n])
	}
	if got.Len() != mirrorWindow {
		t.Fatalf("got %d bytes ahead, want %d", got.Len(), mirrorWindow)
	}
	page.SetReadDeadline(time.Now().Add(50 * time.Millisecond))
	if _, err := page.Read(buf); err == nil {
		t.Fatal("it sent more than the page takes")
	}
	page.SetReadDeadline(time.Now().Add(5 * time.Second))
	if _, err := page.Write([]byte{0, mirrorWindow >> 16, 0, 0}); err != nil {
		t.Fatal(err)
	}
	for {
		if n, err = page.Read(buf); err != nil {
			t.Fatal(err)
		}
		if buf[0] == mirrorEnd {
			break
		}
		got.Write(buf[1:n])
	}
	if got.String() != body {
		t.Error("the bytes are not the same")
	}
	page.Close()
	<-done

	page, done = ask("https://quay.io/v2/a/b/blobs/broken")
	for err = nil; err == nil; {
		if n, err = page.Read(buf); err == nil && buf[0] == mirrorEnd {
			t.Error("an end of an answer that broke off")
		}
	}
	<-done
}
