package github

import (
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

type transport func(*http.Request) *http.Response

func (t transport) RoundTrip(r *http.Request) (*http.Response, error) { return t(r), nil }

func answer(status int, body string, header ...string) *http.Response {
	h := http.Header{}
	for i := 0; i < len(header); i += 2 {
		h.Set(header[i], header[i+1])
	}
	return &http.Response{StatusCode: status, Status: http.StatusText(status), Header: h, Body: io.NopCloser(strings.NewReader(body)), ContentLength: int64(len(body))}
}

func get(g *GitHub, method, path string) *httptest.ResponseRecorder {
	w := httptest.NewRecorder()
	g.ServeHTTP(w, httptest.NewRequest(method, path, nil))
	return w
}

func TestPaths(t *testing.T) {
	const sha = "0123456789012345678901234567890123456789"
	for path, want := range map[string]string{
		"/o/r/releases/download/v1/install.yaml":            "https://github.com/o/r/releases/download/v1/install.yaml",
		"/o/r/releases/download/kustomize%2Fv5/a.yaml":      "https://github.com/o/r/releases/download/kustomize%2Fv5/a.yaml",
		"/o/r/releases/download/kustomize/v5/a.yaml":        "https://github.com/o/r/releases/download/kustomize/v5/a.yaml",
		"/o/r/releases/latest/download/install.yaml":        "https://github.com/o/r/releases/latest/download/install.yaml",
		"/repos/o/r/commits/HEAD":                           "https://api.github.com/repos/o/r/commits/HEAD",
		"/repos/o/r/commits/feat%2Fx":                       "https://api.github.com/repos/o/r/commits/feat%2Fx",
		"/repos/o/r/commits/main/pulls":                     "",
		"/repos/o/r/git/trees/" + sha + "?per_page=1":       "https://api.github.com/repos/o/r/git/trees/" + sha + "?recursive=1",
		"/repos/o/r/git/trees/main":                         "",
		"/repos/o/r/contents/README.md":                     "",
		"/repos/o/r":                                        "",
		"/user":                                             "",
		"/o/r":                                              "",
		"/o/r/archive/refs/tags/v1.tar.gz":                  "",
		"/o/r/releases/download/v1/%2e%2e/%2e%2e/a":         "",
		"/repos/o/r/commits/..%2f..%2f..%2f..%2fuser":       "",
		"/o/r/releases/download/../../../../login/x":        "",
		"/evil.example.com/x@y/releases/download/v1/a.yaml": "",
	} {
		got := ""
		g := New("")
		g.client.Transport = transport(func(r *http.Request) *http.Response { got = r.URL.String(); return answer(200, "ok") })
		w := get(g, http.MethodGet, path)
		if got != want || (w.Code == http.StatusOK) != (want != "") {
			t.Errorf("%s: %q (%d), want %q", path, got, w.Code, want)
		}
	}
	if w := get(New(""), http.MethodPost, "/o/r/releases/download/v1/a.yaml"); w.Code != http.StatusMethodNotAllowed {
		t.Error("POST:", w.Code)
	}
}

// The token goes to the API only, and a release comes from the storage of GitHub.
func TestRelease(t *testing.T) {
	g := New("secret")
	var asked []string
	g.client.Transport = transport(func(r *http.Request) *http.Response {
		asked = append(asked, r.URL.Host+" "+r.Header.Get("Authorization"))
		if r.URL.Host == "github.com" {
			return answer(302, "", "Location", "https://release-assets.githubusercontent.com/x")
		}
		return answer(200, "kind: A\n", "Content-Type", "application/octet-stream", "Set-Cookie", "a=b")
	})
	w := get(g, http.MethodGet, "/o/r/releases/download/v1/a.yaml")
	if w.Code != 200 || w.Body.String() != "kind: A\n" || w.Header().Get("Content-Type") != "application/octet-stream" || w.Header().Get("Set-Cookie") != "" {
		t.Error(w.Code, w.Body, w.Header())
	}
	get(g, http.MethodGet, "/repos/o/r/commits/main")
	if got := strings.Join(asked, ","); got != "github.com ,release-assets.githubusercontent.com ,api.github.com Bearer secret" {
		t.Error(got)
	}
}

func TestRedirect(t *testing.T) {
	for _, to := range []string{"https://evil.example.com/", "http://github.com/", "https://githubusercontent.com.evil.example/", "https://169.254.169.254/", "https://github.com:8443/"} {
		g := New("")
		asked := 0
		g.client.Transport = transport(func(*http.Request) *http.Response { asked++; return answer(302, "", "Location", to) })
		if w := get(g, http.MethodGet, "/o/r/releases/download/v1/a.yaml"); w.Code != http.StatusBadGateway || asked != 1 {
			t.Errorf("%s: %d after %d requests", to, w.Code, asked)
		}
	}
}

func TestErrors(t *testing.T) {
	for from, want := range map[int]int{403: 403, 404: 404, 422: 422, 429: 429, 401: 502, 500: 502} {
		g := New("")
		g.client.Transport = transport(func(*http.Request) *http.Response {
			return answer(from, "API rate limit exceeded for 203.0.113.7")
		})
		if w := get(g, http.MethodGet, "/repos/o/r/commits/main"); w.Code != want || strings.Contains(w.Body.String(), "203.0.113.7") {
			t.Errorf("%d: %d %s", from, w.Code, w.Body)
		}
	}
}

func TestMaxSize(t *testing.T) {
	g := New("")
	length := int64(MaxSize + 1)
	g.client.Transport = transport(func(*http.Request) *http.Response {
		res := answer(200, "")
		res.Body, res.ContentLength = io.NopCloser(io.LimitReader(zeros{}, MaxSize+1)), length
		return res
	})
	if w := get(g, http.MethodGet, "/o/r/releases/download/v1/image.tar"); w.Code != http.StatusRequestEntityTooLarge {
		t.Error(w.Code)
	}
	// one that does not say its size
	length = -1
	defer func() {
		if recover() != http.ErrAbortHandler {
			t.Error("a file that is too large looks whole")
		}
	}()
	get(g, http.MethodGet, "/o/r/releases/download/v1/image.tar")
}

type zeros struct{}

func (zeros) Read(p []byte) (int, error) { clear(p); return len(p), nil }
