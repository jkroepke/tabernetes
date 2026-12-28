package index

import (
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// indexed is a service that has the index of a layer.
func indexed(t *testing.T) (*Server, string) {
	t.Helper()
	var blob bytes.Buffer
	z := gzip.NewWriter(&blob)
	z.Write(layer(t))
	z.Close()
	s, digest := &Server{dir: t.TempDir(), span: 256 << 10, making: map[string]bool{}}, fmt.Sprintf("%x", sha256.Sum256(blob.Bytes()))
	if _, err := s.write(&blob, digest); err != nil {
		t.Fatal(err)
	}
	return s, digest
}

func TestFirst(t *testing.T) {
	s, digest := indexed(t)
	parts, err := s.parts(digest)
	if err != nil || parts < 8 {
		t.Fatalf("%d parts, %v", parts, err)
	}
	image := "library/nginx"
	ask := func(method, body string) (int, string) {
		w := httptest.NewRecorder()
		s.ServeHTTP(w, httptest.NewRequest(method, "/docker.io/v2/"+image+"/index/sha256:"+digest+"/first", strings.NewReader(body)))
		return w.Code, w.Body.String()
	}
	want := func(want string) {
		t.Helper()
		if code, got := ask(http.MethodGet, ""); code != http.StatusOK || got != want {
			t.Fatalf("%d %q instead of %q", code, got, want)
		}
	}
	report := func(body string, want int) {
		t.Helper()
		if code, msg := ask(http.MethodPost, body); code != want {
			t.Fatalf("%q: %d %s", body, code, msg)
		}
	}
	want("") // nobody told anything
	report("0,5-6,2", http.StatusNoContent)
	want("0,5-6,2")
	for _, bad := range []string{"", "x", "1-", "-1", "3-2", "1,1", "0-9999999999", "0,1-2,2"} {
		report(bad, http.StatusBadRequest)
	}
	report(strings.Repeat("1,", maxReport), http.StatusRequestEntityTooLarge)
	want("0,5-6,2")
	// what one of three has does not count
	report("0,5-6,2", http.StatusNoContent)
	report("7,3", http.StatusNoContent)
	want("0,5-6,2")
	// the last ones count
	for range reports {
		report("4,1", http.StatusNoContent)
	}
	want("4,1")
	if n := len(s.reports(digest)); n != reports {
		t.Errorf("%d reports", n)
	}

	// another image with this layer
	image = "library/redis"
	want("4,1")
	report("4,2", http.StatusNoContent)
	want("4,2")
	image = "library/httpd"
	want("4,1")
	image = "library/nginx"
	want("4,1")

	// the file does not grow for good
	for i := range 40 {
		image = fmt.Sprintf("a/%d", i)
		report("0"+strings.Repeat(" ", maxReport-2), http.StatusNoContent)
		if err := s.report(digest, image, strings.Repeat("0,", maxReport/2)); err != nil {
			t.Fatal(err)
		}
	}
	fi, err := os.Stat(filepath.Join(s.dir, digest+firstFiles))
	if err != nil || fi.Size() > maxFile || fi.Size() < maxFile/2 {
		t.Errorf("%v, %v", fi, err)
	}
	image = "library/nginx"
	want("0")

	w := httptest.NewRecorder()
	s.ServeHTTP(w, httptest.NewRequest(http.MethodPost, "/docker.io/v2/library/nginx/index/sha256:"+digest, nil))
	if w.Code != http.StatusNotFound {
		t.Errorf("POST for the head: %d", w.Code)
	}
	digest = strings.Repeat("0", 64)
	report("0", http.StatusNotFound)
}
