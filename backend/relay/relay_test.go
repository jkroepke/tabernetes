package relay

import (
	"bufio"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

const topic = "/tabernetes-0123456789abcdef"

func post(t *testing.T, url, body string) int {
	t.Helper()
	r, err := http.Post(url, "text/plain", strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	r.Body.Close()
	return r.StatusCode
}

// listen returns the next line of a subscription that has text in it.
func listen(t *testing.T, url string) func(text string) string {
	t.Helper()
	r, err := http.Get(url)
	if err != nil || r.StatusCode != http.StatusOK {
		t.Fatal(r, err)
	}
	t.Cleanup(func() { r.Body.Close() })
	stop := time.AfterFunc(5*time.Second, func() { r.Body.Close() })
	t.Cleanup(func() { stop.Stop() })
	sc := bufio.NewScanner(r.Body)
	return func(text string) string {
		t.Helper()
		for sc.Scan() {
			if strings.Contains(sc.Text(), text) {
				return sc.Text()
			}
		}
		t.Fatalf("no line with %q: %v", text, sc.Err())
		return ""
	}
}

func TestRelay(t *testing.T) {
	s := New()
	srv := httptest.NewServer(s)
	defer srv.CloseClientConnections()
	if code := post(t, srv.URL+topic, "early"); code != 200 {
		t.Fatal(code)
	}
	sse, lines, late := listen(t, srv.URL+topic+"/sse"), listen(t, srv.URL+topic+"/json?since=30s"), listen(t, srv.URL+topic+"x/sse")
	if l := lines("{"); !strings.Contains(l, `"event":"open"`) {
		t.Error(l)
	}
	if l := lines("{"); !strings.Contains(l, `"message":"early"`) {
		t.Error(l)
	}
	if l := sse("e"); l != "event: open" {
		t.Error(l)
	}
	post(t, srv.URL+topic, "now")
	post(t, srv.URL+topic+"x", "other")
	for _, next := range []func(string) string{sse, lines} {
		if l := next(`"event":"message"`); !strings.Contains(l, `"message":"now"`) {
			t.Error(l)
		}
	}
	if l := late(`"event":"message"`); !strings.HasPrefix(l, "data: {") || !strings.Contains(l, `"message":"other"`) {
		t.Error(l)
	}
}

func TestLimits(t *testing.T) {
	s := New()
	srv := httptest.NewServer(s)
	defer srv.Close()
	for path, body := range map[string]string{"/mytopic": "x", "/tabernetes-short": "x", topic + "/sse": "x"} {
		if code := post(t, srv.URL+path, body); code != 404 && code != 405 {
			t.Errorf("%s: %d", path, code)
		}
	}
	if code := post(t, srv.URL+topic, strings.Repeat("x", maxMessage+1)); code != http.StatusRequestEntityTooLarge {
		t.Error(code)
	}
	if code := post(t, srv.URL+topic, ""); code != http.StatusBadRequest {
		t.Error(code)
	}
	s.messages = make([]message, maxMessages)
	for i := range s.messages {
		s.messages[i].at = time.Now()
	}
	post(t, srv.URL+topic, "x")
	if n := len(s.messages); n != maxMessages || s.messages[n-1].Message != "x" {
		t.Errorf("%d messages", n)
	}
	s.messages[0].at = time.Now().Add(-2 * keep)
	post(t, srv.URL+topic, "y")
	if n := len(s.messages); n != maxMessages {
		t.Errorf("%d messages", n)
	}
}
