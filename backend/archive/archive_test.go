package archive

import (
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestArchives(t *testing.T) {
	var asked []string
	github := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		asked = append(asked, r.URL.Path)
		if r.Header.Get("Authorization") != "" || r.Header.Get("Cookie") != "" {
			t.Error("GitHub gets a login")
		}
		switch r.URL.Path {
		case "/o/r/tar.gz/HEAD", "/o/.github/tar.gz/feat/a+b":
			io.WriteString(w, "archive")
		case "/o/r/tar.gz/large":
			io.WriteString(w, "more than the limit")
		case "/o/r/tar.gz/moved":
			http.Redirect(w, r, "/o/r/tar.gz/HEAD", http.StatusFound)
		case "/o/r/tar.gz/busy":
			w.WriteHeader(http.StatusTooManyRequests)
		default:
			http.NotFound(w, r)
		}
	}))
	defer github.Close()
	a := New()
	a.base, a.limit = github.URL, 10
	srv := httptest.NewServer(a)
	defer srv.Close()

	for _, x := range []struct {
		method, path string
		status       int
		passed       bool
	}{
		{"GET", "/github.com/o/r/tar.gz/HEAD", 200, true},
		{"HEAD", "/github.com/o/r/tar.gz/HEAD", 200, true},
		{"GET", "/github.com/o/.github/tar.gz/feat/a+b", 200, true},
		{"GET", "/github.com/o/r/tar.gz/none", 422, true},
		{"GET", "/github.com/o/r/tar.gz/busy", 429, true},
		{"GET", "/github.com/o/r/tar.gz/moved", 502, true},
		{"POST", "/github.com/o/r/tar.gz/HEAD", 405, false},
		{"GET", "/github.com/o/r/tar.gz/HEAD?x=1", 404, false},
		{"GET", "/github.com/o/r/zip/HEAD", 404, false},
		{"GET", "/github.com/o/r/tar.gz/", 404, false},
		{"GET", "/github.com/o/r/tar.gz/a/%2e%2e/%2e%2e/b", 404, false},
		{"GET", "/github.com/o/%2e%2e/tar.gz/HEAD", 404, false},
		{"GET", "/github.com/o/r/tar.gz/a%0d%0ab", 404, false},
		{"GET", "/github.com/o/r/tar.gz/a%3Fb", 404, false},
		{"GET", "/gitlab.com/o/r/tar.gz/HEAD", 404, false},
	} {
		asked = nil
		req, _ := http.NewRequest(x.method, srv.URL+x.path, nil)
		req.Header.Set("Authorization", "Basic x")
		req.Header.Set("Cookie", "a=b")
		res, err := http.DefaultTransport.RoundTrip(req)
		if err != nil {
			t.Fatal(err)
		}
		b, _ := io.ReadAll(res.Body)
		res.Body.Close()
		if res.StatusCode != x.status || x.passed != (len(asked) == 1) {
			t.Errorf("%s %s: %d %q, asked %q", x.method, x.path, res.StatusCode, b, asked)
		}
		if x.method == "GET" && x.status == 200 && string(b) != "archive" {
			t.Errorf("%s: %q", x.path, b)
		}
	}

	// a part of an archive is no archive
	res, err := http.Get(srv.URL + "/github.com/o/r/tar.gz/large")
	if err == nil {
		_, err = io.ReadAll(res.Body)
		res.Body.Close()
	}
	if err == nil {
		t.Error("an archive over the limit ends without an error")
	}
}
