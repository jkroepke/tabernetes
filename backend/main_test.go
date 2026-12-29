package main

import (
	"encoding/base64"
	"flag"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/coder/websocket"
	"github.com/jkroepke/tabernetes/backend/gateway"
)

const testToken = "a token for the tests"

func start(t *testing.T, pages origins, clients int) string {
	t.Helper()
	s := newGateway(testToken, pages, clients)
	s.config.MaxStreams = 4
	var err error
	if s.config.Rules, err = gateway.NewRules(nil, nil); err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewServer(s)
	t.Cleanup(srv.Close)
	return srv.URL
}

func dial(t *testing.T, url, token, origin string) (*websocket.Conn, *http.Response, error) {
	t.Helper()
	header := http.Header{}
	if origin != "" {
		header.Set("Origin", origin)
	}
	return websocket.Dial(t.Context(), url, &websocket.DialOptions{
		HTTPHeader:   header,
		Subprotocols: []string{protocol, tokenPrefix + base64.RawURLEncoding.EncodeToString([]byte(token))},
	})
}

func TestGatewayAccess(t *testing.T) {
	url, lab := start(t, nil, 9), start(t, origins{"https://lab.example.com"}, 9)
	for _, x := range []struct {
		url, token, origin string
		status             int
	}{
		{url, testToken, "http://localhost:1313", 101},
		{url, testToken, "http://127.0.0.1:8079", 101},
		{url, testToken, "", 101},
		{url, "wrong", "http://localhost:1313", 401},
		{url, "", "http://localhost:1313", 401},
		{url, testToken, "https://evil.example.com", 403},
		{url, testToken, "https://localhost.example.com", 403},
		{url, testToken, "null", 403},
		{lab, testToken, "https://lab.example.com", 101},
		{lab, testToken, "https://lab.example.com:8443", 403},
		{lab, testToken, "http://localhost:1313", 403},
	} {
		ws, r, err := dial(t, x.url, x.token, x.origin)
		if r == nil {
			t.Fatal(err)
		}
		if r.StatusCode != x.status {
			t.Errorf("token %q, origin %s: status %d, want %d", x.token, x.origin, r.StatusCode, x.status)
		}
		if ws != nil {
			ws.CloseNow()
		}
	}
}

// A stream through the WebSocket: the rules deny its address, which needs no network.
func TestGateway(t *testing.T) {
	ws, _, err := dial(t, start(t, nil, 1), testToken, "http://localhost:1313")
	if err != nil {
		t.Fatal(err)
	}
	defer ws.CloseNow()
	if err := ws.Write(t.Context(), websocket.MessageBinary, []byte{1, 0, 0, 0, 7, 6, 10, 0, 0, 1, 0, 80}); err != nil {
		t.Fatal(err)
	}
	if _, m, err := ws.Read(t.Context()); err != nil || string(m) != "\x05\x00\x00\x00\x07\x03" {
		t.Errorf("%q, %v", m, err)
	}
	if err := ws.Write(t.Context(), websocket.MessageText, []byte("hello")); err != nil {
		t.Fatal(err)
	}
	if _, _, err := ws.Read(t.Context()); websocket.CloseStatus(err) != websocket.StatusProtocolError {
		t.Error(err)
	}
}

func TestMaxClients(t *testing.T) {
	url := start(t, nil, 1)
	ws, _, err := dial(t, url, testToken, "")
	if err != nil {
		t.Fatal(err)
	}
	defer ws.CloseNow()
	if _, r, _ := dial(t, url, testToken, ""); r == nil || r.StatusCode != http.StatusServiceUnavailable {
		t.Errorf("a second client got %v", r)
	}
}

func TestCORS(t *testing.T) {
	next := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { io.WriteString(w, "image") })
	lab := origins{"https://lab.example.com"}
	for _, x := range []struct {
		pages                origins
		method, origin, site string
		status               int
	}{
		{lab, "GET", "https://lab.example.com", "cross-site", 200},
		{lab, "OPTIONS", "https://lab.example.com", "cross-site", 204},
		{lab, "GET", "https://evil.example.com", "cross-site", 403},
		{lab, "OPTIONS", "https://evil.example.com", "cross-site", 403},
		{lab, "GET", "", "same-origin", 200},
		{lab, "GET", "", "cross-site", 403}, // an <img>
		{lab, "GET", "", "", 403},           // docker pull
		{nil, "GET", "http://localhost:1313", "", 200},
		{nil, "GET", "https://lab.example.com", "", 403},
		{origins{"*"}, "GET", "https://evil.example.com", "", 200},
	} {
		r := httptest.NewRequest(x.method, "/mirror/docker.io/v2/", nil)
		if x.origin != "" {
			r.Header.Set("Origin", x.origin)
		}
		if x.site != "" {
			r.Header.Set("Sec-Fetch-Site", x.site)
		}
		w := httptest.NewRecorder()
		x.pages.cors(false, next).ServeHTTP(w, r)
		if w.Code != x.status {
			t.Errorf("%+v: %d", x, w.Code)
		}
		if got := w.Header().Get("Access-Control-Allow-Origin"); (got == x.origin && got != "") != (x.status < 300 && x.origin != "") {
			t.Errorf("%+v: allows %q", x, got)
		}
	}
}

// A node in Docker has no origin.
func TestPrograms(t *testing.T) {
	h := origins{"https://lab.example.com"}.cors(true, http.HandlerFunc(func(http.ResponseWriter, *http.Request) {}))
	for origin, want := range map[string]int{"": 200, "https://lab.example.com": 200, "https://evil.example.com": 403} {
		r, w := httptest.NewRequest(http.MethodGet, "/relay/x/json", nil), httptest.NewRecorder()
		if origin != "" {
			r.Header.Set("Origin", origin)
		}
		if h.ServeHTTP(w, r); w.Code != want {
			t.Errorf("%q: %d", origin, w.Code)
		}
	}
}

func TestParse(t *testing.T) {
	t.Setenv("REGISTRY_MIRROR", "ghcr.io")
	t.Setenv("LISTEN", ":1")
	t.Setenv("VERBOSE", "")
	t.Setenv("ORIGIN", "https://a.example, https://b.example")
	fs := flag.NewFlagSet("", flag.ContinueOnError)
	var l list
	fs.Var(&l, "origin", "")
	fs.Bool("verbose", false, "")
	listen, registries := fs.String("listen", "", ""), fs.String("registry-mirror", "docker.io", "")
	if err := parse(fs, []string{"-listen", ":2"}); err != nil {
		t.Fatal(err)
	}
	if *listen != ":2" || *registries != "ghcr.io" || l.String() != "https://a.example,https://b.example" {
		t.Error(*listen, *registries, l)
	}
}

func TestToken(t *testing.T) {
	file := filepath.Join(t.TempDir(), "token")
	if err := os.WriteFile(file, []byte(testToken+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if token, err := readToken(file); err != nil || token != testToken {
		t.Errorf("%q, %v", token, err)
	}
	if token, err := readToken(""); err != nil || token != "" {
		t.Errorf("%q, %v", token, err)
	}
	t.Setenv(tokenEnv, "short")
	if _, err := readToken(""); err == nil {
		t.Error("a short token is no error")
	}
}

func TestFeatures(t *testing.T) {
	on, err := parseFeatures(defaultFeatures)
	if err != nil || len(on) != 5 || on["turn"] {
		t.Error(on, err)
	}
	if on, err := parseFeatures("relay, turn"); err != nil || len(on) != 2 || !on["turn"] {
		t.Error(on, err)
	}
	if _, err := parseFeatures("mirror,cache"); err == nil {
		t.Error("an unknown one is accepted")
	}
	if err := run([]string{"-features", "turn"}); err == nil || !strings.Contains(err.Error(), "-turn-ip") {
		t.Error("turn without an address:", err)
	}
}
