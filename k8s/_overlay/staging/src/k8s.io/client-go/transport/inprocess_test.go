package transport

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// inProcessPair returns a client of a TLS server whose handler it calls
// directly, after the first request.
func inProcessPair(t *testing.T, handler http.HandlerFunc) (*http.Client, string) {
	t.Helper()
	srv := httptest.NewUnstartedServer(handler)
	srv.EnableHTTP2 = true
	srv.StartTLS()
	t.Cleanup(srv.Close)
	stop := make(chan struct{})
	t.Cleanup(func() { close(stop) })
	if err := ServeInProcess(srv.Listener.Addr().String(), handler, true, stop); err != nil {
		t.Fatal(err)
	}
	ca := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: srv.Certificate().Raw})
	rt, err := New(&Config{TLS: TLSConfig{CAData: ca}, BearerToken: "secret"})
	if err != nil {
		t.Fatal(err)
	}
	return &http.Client{Transport: rt}, srv.URL
}

// first makes the request that goes over the network.
func first(t *testing.T, c *http.Client, url string) {
	t.Helper()
	resp, err := c.Get(url)
	if err != nil {
		t.Fatal(err)
	}
	io.Copy(io.Discard, resp.Body)
	resp.Body.Close()
}

// TestInProcessSameAnswer compares the answers over the network and without.
func TestInProcessSameAnswer(t *testing.T) {
	big := bytes.Repeat([]byte("0123456789abcdef"), 5<<20/16)
	c, url := inProcessPair(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Seen", fmt.Sprint(r.Method, r.URL, r.RequestURI, r.Proto, r.Header.Get("Authorization"), r.Header.Get("User-Agent"), r.TLS != nil))
		r.Header.Del("Authorization")
		body, err := io.ReadAll(r.Body)
		if err != nil {
			t.Error(err)
		}
		switch r.URL.Path {
		case "/none":
			w.WriteHeader(http.StatusNoContent)
		case "/missing":
			http.Error(w, "missing", http.StatusNotFound)
		case "/big":
			w.Header().Set("Content-Type", "application/octet-stream")
			for i := 0; i < len(big); i += 10000 {
				w.Write(big[i:min(i+10000, len(big))])
			}
		default:
			fmt.Fprintf(w, "%d %x", len(body), sha256.Sum256(body))
		}
	})
	ask := func(method, path string, body []byte) string {
		req, _ := http.NewRequest(method, url+path, bytes.NewReader(body))
		resp, err := c.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		b, err := io.ReadAll(resp.Body)
		if err != nil {
			t.Fatal(err)
		}
		if req.Header.Get("Authorization") != "" {
			t.Error("the request of the caller has changed")
		}
		return fmt.Sprintf("%s %s %s %s %d %x", resp.Status, resp.Proto, resp.Header.Get("Content-Type"), resp.Header.Get("X-Seen"), len(b), sha256.Sum256(b))
	}
	for _, q := range []struct {
		method, path string
		body         []byte
	}{
		{"GET", "/", nil}, {"GET", "/a%2Fb/c?x=1&y=%20", nil}, {"POST", "/", []byte("hello")}, {"PUT", "/", big},
		{"GET", "/none", nil}, {"DELETE", "/missing", nil}, {"GET", "/big", nil}, {"HEAD", "/big", nil},
	} {
		in, _ := c.Transport.(*bearerAuthRoundTripper).rt.(*trackedTransport)
		var tr *inProcessTransport
		if in != nil {
			tr = in.rt.(*inProcessTransport)
		} else {
			tr = c.Transport.(*bearerAuthRoundTripper).rt.(*inProcessTransport)
		}
		tr.verified.Clear()
		network := ask(q.method, q.path, q.body)
		if _, ok := tr.verified.Load(strings.TrimPrefix(url, "https://")); !ok {
			t.Fatal("not verified after a request")
		}
		if direct := ask(q.method, q.path, q.body); direct != network {
			t.Errorf("%s %s:\nnetwork %.300s\ndirect  %.300s", q.method, q.path, network, direct)
		}
	}
}

func TestInProcessWrongCA(t *testing.T) {
	_, url := inProcessPair(t, func(w http.ResponseWriter, r *http.Request) {})
	rt, err := New(&Config{BearerToken: "secret"}) // the CAs of the system
	if err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if resp, err := (&http.Client{Transport: rt}).Get(url); err == nil || !strings.Contains(err.Error(), "certificate") {
			t.Fatalf("got %v, %v", resp, err)
		}
	}
}

// TestInProcessWatch reads a stream while the handler writes it, and ends it
// from the side of the client.
func TestInProcessWatch(t *testing.T) {
	events, gone := make(chan string), make(chan error, 1)
	c, url := inProcessPair(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/watch" {
			return
		}
		w.(http.Flusher).Flush()
		for {
			select {
			case e := <-events:
				io.WriteString(w, e)
				w.(http.Flusher).Flush()
			case <-r.Context().Done():
				gone <- r.Context().Err()
				return
			}
		}
	})
	first(t, c, url)
	end := map[string]func(cancel context.CancelFunc, resp *http.Response){
		"close":  func(_ context.CancelFunc, resp *http.Response) { resp.Body.Close() },
		"cancel": func(cancel context.CancelFunc, _ *http.Response) { cancel() },
	}
	for name, end := range end {
		ctx, cancel := context.WithCancel(context.Background())
		req, _ := http.NewRequestWithContext(ctx, "GET", url+"/watch", nil)
		resp, err := c.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		b := make([]byte, 100)
		for _, e := range []string{"one", "two", "three"} {
			events <- e
			if n, err := resp.Body.Read(b); err != nil || string(b[:n]) != e {
				t.Fatalf("%s: read %q, %v", name, b[:n], err)
			}
		}
		end(cancel, resp)
		select {
		case <-gone:
		case <-time.After(10 * time.Second):
			t.Fatalf("%s: the handler does not know that the client is gone", name)
		}
		if _, err := resp.Body.Read(b); err == nil || err == io.EOF {
			t.Errorf("%s: read after the end: %v", name, err)
		}
		cancel()
	}
}

func TestInProcessErrors(t *testing.T) {
	c, url := inProcessPair(t, func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/wait":
			<-r.Context().Done()
		case "/abort":
			panic(http.ErrAbortHandler)
		case "/half":
			io.WriteString(w, "half")
			w.(http.Flusher).Flush()
			panic(http.ErrAbortHandler)
		case "/endless":
			for {
				if _, err := w.Write(make([]byte, 100000)); err != nil {
					return
				}
			}
		}
	})
	first(t, c, url)
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, "GET", url+"/wait", nil)
	if _, err := c.Do(req); !errors.Is(err, context.DeadlineExceeded) {
		t.Errorf("wait: %v", err)
	}
	if _, err := c.Get(url + "/abort"); err == nil {
		t.Error("abort: no error")
	}
	resp, err := c.Get(url + "/half")
	if err != nil {
		t.Fatal(err)
	}
	if b, err := io.ReadAll(resp.Body); string(b) != "half" || err == nil {
		t.Errorf("half: %q, %v", b, err)
	}
	// The handler waits when the client does not read, and ends with it.
	resp, err = c.Get(url + "/endless")
	if err != nil {
		t.Fatal(err)
	}
	if n, err := io.CopyN(io.Discard, resp.Body, 10<<20); n != 10<<20 || err != nil {
		t.Errorf("endless: %d, %v", n, err)
	}
	time.Sleep(20 * time.Millisecond)
	s := resp.Body.(inProcessBody).s
	s.mu.Lock()
	if s.size < inProcessBuffer/2 || s.size > inProcessBuffer+100000 {
		t.Errorf("endless: %d bytes buffered", s.size)
	}
	s.mu.Unlock()
	resp.Body.Close()
}
