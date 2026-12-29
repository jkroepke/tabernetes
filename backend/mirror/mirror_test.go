package mirror

import (
	"context"
	"crypto/tls"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"
)

var digest = "sha256:" + strings.Repeat("a", 64)

// upstream is a registry whose images need a token, with the layers on another server.
type upstream struct {
	t      *testing.T
	login  string // that the token server wants
	tokens int
	url    string
}

func (u *upstream) start() *Mirror {
	u.t.Helper()
	cdn := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if a := r.Header.Get("Authorization"); a != "" {
			u.t.Errorf("the server of the layers got %q", a)
		}
		http.ServeContent(w, r, "", time.Time{}, strings.NewReader("0123456789"))
	}))
	u.t.Cleanup(cdn.Close)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/token" {
			if _, p, _ := r.BasicAuth(); p != u.login {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			u.tokens++
			fmt.Fprintf(w, `{"token":"%s %s","expires_in":300}`, r.FormValue("service"), r.FormValue("scope"))
			return
		}
		scope := "repository:library/nginx:pull"
		if r.Header.Get("Authorization") != "Bearer hub "+scope {
			w.Header().Set("Www-Authenticate", fmt.Sprintf(`Bearer realm="%s/token",service="hub",scope="%s"`, u.url, scope))
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		switch r.URL.Path {
		case "/v2/library/nginx/manifests/latest":
			w.Header().Set("Docker-Content-Digest", digest)
			w.Header().Set("Content-Type", "x/"+r.Header.Get("Accept"))
			w.Header().Set("Set-Cookie", "a=b")
			io.WriteString(w, "manifest")
		case "/v2/library/nginx/blobs/" + digest:
			http.Redirect(w, r, cdn.URL, http.StatusTemporaryRedirect)
		case "/v2/library/nginx/tags/list":
			io.WriteString(w, r.URL.RawQuery)
		case "/v2/library/nginx/manifests/busy":
			w.Header().Set("Retry-After", "60")
			w.WriteHeader(http.StatusTooManyRequests)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	u.t.Cleanup(srv.Close)
	u.url = srv.URL
	config := ""
	if u.login != "" {
		config = fmt.Sprintf(`{"auths":{"https://index.docker.io/v1/":{"auth":%q}}}`, base64.StdEncoding.EncodeToString([]byte("joe:secret")))
	}
	m, err := New("docker.io="+srv.URL+", ghcr.io", config)
	if err != nil {
		u.t.Fatal(err)
	}
	return m
}

func get(m http.Handler, path string, header ...string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(http.MethodGet, path, nil)
	for i := 0; i < len(header); i += 2 {
		r.Header.Set(header[i], header[i+1])
	}
	w := httptest.NewRecorder()
	m.ServeHTTP(w, r)
	return w
}

func TestMirror(t *testing.T) {
	for _, login := range []string{"", "secret"} {
		u := &upstream{t: t, login: login}
		m := u.start()
		w := get(m, "/docker.io/v2/library/nginx/manifests/latest", "Accept", "index", "Cookie", "c", "Authorization", "Basic x")
		h := w.Header()
		if w.Code != 200 || w.Body.String() != "manifest" || h.Get("Docker-Content-Digest") != digest || h.Get("Content-Type") != "x/index" || h.Get("Set-Cookie") != "" || h.Get("Cache-Control") != "no-cache" {
			t.Errorf("manifest: %d %q %v", w.Code, w.Body, h)
		}
		w = get(m, "/docker.io/v2/library/nginx/blobs/"+digest, "Range", "bytes=2-4")
		if h := w.Header(); w.Code != 206 || w.Body.String() != "234" || h.Get("Content-Range") != "bytes 2-4/10" || !strings.Contains(h.Get("Cache-Control"), "immutable") {
			t.Errorf("part of a layer: %d %q %v", w.Code, w.Body, h)
		}
		if w = get(m, "/docker.io/v2/library/nginx/tags/list?n=2"); w.Body.String() != "n=2" {
			t.Errorf("tags: %q", w.Body)
		}
		if w = get(m, "/docker.io/v2/library/nginx/manifests/busy"); w.Code != 429 || w.Header().Get("Retry-After") != "60" || w.Header().Get("Cache-Control") != "no-store" {
			t.Errorf("too many requests: %d %v", w.Code, w.Header())
		}
		b, err := m.Blob(t.Context(), "docker.io", "library/nginx", digest)
		if err != nil {
			t.Fatal(err)
		}
		if all, _ := io.ReadAll(b); string(all) != "0123456789" {
			t.Errorf("layer: %q", all)
		}
		b.Close()
		if u.tokens != 1 {
			t.Errorf("%d tokens", u.tokens)
		}
	}
}

func TestWrongLogin(t *testing.T) {
	u := &upstream{t: t, login: "another"}
	if w := get(u.start(), "/docker.io/v2/library/nginx/manifests/latest"); w.Code != 401 {
		t.Errorf("%d %s", w.Code, w.Body)
	}
}

func TestList(t *testing.T) {
	m := (&upstream{t: t}).start()
	for path, want := range map[string]int{
		"/docker.io/v2/":                                    200,
		"/quay.io/v2/":                                      403,
		"/quay.io/v2/a/b/manifests/latest":                  403,
		"/127.0.0.1:80/v2/a/b/manifests/latest":             403,
		"/docker.io/v2/library/nginx/manifests/none":        404,
		"/docker.io/v2/library/../nginx/manifests/latest":   404,
		"/docker.io/v2/library/nginx/manifests/../../token": 404,
		"/docker.io/v2/library/nginx/blobs/latest":          404,
		"/docker.io/v2/library/nginx/blobs/uploads/":        404,
		"/docker.io/token":                                  404,
	} {
		if w := get(m, path); w.Code != want {
			t.Errorf("%s: %d, want %d", path, w.Code, want)
		}
	}
	w := httptest.NewRecorder()
	m.ServeHTTP(w, httptest.NewRequest(http.MethodPost, "/docker.io/v2/library/nginx/manifests/latest", nil))
	if w.Code != 405 {
		t.Errorf("POST: %d", w.Code)
	}
}

func TestRedirect(t *testing.T) {
	for to, ok := range map[string]bool{"https://cdn.quay.io/x": true, "http://quay.io/x": false} {
		r := httptest.NewRequest(http.MethodGet, to, nil)
		r.Header.Set("Authorization", "x")
		err := redirect(r, []*http.Request{httptest.NewRequest(http.MethodGet, "https://quay.io/y", nil)})
		if (err == nil) != ok || ok && r.Header.Get("Authorization") != "" {
			t.Errorf("%s: %v, %v", to, err, r.Header)
		}
	}
}

func TestNew(t *testing.T) {
	auth := base64.StdEncoding.EncodeToString([]byte("joe:secret"))
	for _, x := range []struct {
		list, config string
		ok           bool
	}{
		{"docker.io,ghcr.io", "", true},
		{"", "", true},
		{"docker.io", `{"auths":{"https://index.docker.io/v1/":{"auth":"` + auth + `"}}}`, true},
		{"docker.io", `{"auths":{"docker.io":{"username":"joe","password":"secret"}}}`, true},
		{"ghcr.io", `{"auths":{"https://index.docker.io/v1/":{}},"credsStore":"desktop"}`, true},
		{"docker.io", `{"auths":{"https://index.docker.io/v1/":{}},"credsStore":"desktop"}`, false},
		{"docker.io", `{"auths":{"docker.io":{"auth":"joe:secret"}}}`, false},
		{"docker.io", `joe:secret`, false},
		{"https://ghcr.io", "", false},
		{"docker.io=registry:5000", "", false},
		{"docker.io=http://registry:5000", "", true},
	} {
		m, err := New(x.list, x.config)
		if (err == nil) != x.ok || err != nil && strings.Contains(err.Error(), "secret") && x.config != "" {
			t.Errorf("%q, %q: %v", x.list, x.config, err)
		}
		if err == nil && x.config != "" && m.Has("docker.io") && m.registries["docker.io"].login != auth {
			t.Errorf("%q: login %q", x.config, m.registries["docker.io"].login)
		}
	}
}

// A mirror of every registry: dial decides what is out of reach.
func TestOpen(t *testing.T) {
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		io.WriteString(w, r.Host+r.URL.Path)
	}))
	defer srv.Close()
	var dialed []string
	m := Open(func(ctx context.Context, network, addr string) (net.Conn, error) {
		dialed = append(dialed, addr)
		if strings.HasPrefix(addr, "private.") {
			return nil, errors.New("denied")
		}
		return (&net.Dialer{}).DialContext(ctx, network, srv.Listener.Addr().String())
	})
	m.client.Transport.(*http.Transport).TLSClientConfig = &tls.Config{InsecureSkipVerify: true}
	for path, want := range map[string]int{
		"/docker.io/v2/library/nginx/manifests/latest":      200,
		"/registry.example.com:5000/v2/a/b/manifests/1":     200,
		"/private.example.com/v2/a/b/manifests/1":           502,
		"/user@registry.example.com/v2/a/b/manifests/1":     403,
		"/registry.example.com/v2/../../etc/manifests/pass": 404,
	} {
		if w := get(m, path); w.Code != want {
			t.Errorf("%s: got %d, want %d", path, w.Code, want)
		}
	}
	slices.Sort(dialed)
	if want := []string{"private.example.com:443", "registry-1.docker.io:443", "registry.example.com:5000"}; !slices.Equal(dialed, want) {
		t.Errorf("dialed %v, want %v", dialed, want)
	}
}
