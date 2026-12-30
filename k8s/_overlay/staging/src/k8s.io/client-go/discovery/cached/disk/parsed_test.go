package disk

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/rest"
)

func TestSharedFiles(t *testing.T) {
	requests := 0
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/api":
			w.Write([]byte(`{"kind":"APIVersions","versions":[]}`))
		case "/apis":
			requests++
			w.Write([]byte(`{"kind":"APIGroupList","groups":[{"name":"a.example","versions":[{"groupVersion":"a.example/v1","version":"v1"}]}]}`))
		default:
			w.Write([]byte(`{"kind":"APIResourceList","groupVersion":"a.example/v1","resources":[{"name":"things","kind":"Thing"}]}`))
		}
	}))
	defer server.Close()
	dir := t.TempDir()
	// a new client for each check, like a new kubectl
	list := func() *metav1.APIResourceList {
		t.Helper()
		c, err := NewCachedDiscoveryClientForConfig(&rest.Config{Host: server.URL}, dir, "", time.Hour)
		if err != nil {
			t.Fatal(err)
		}
		l, err := c.ServerResourcesForGroupVersion("a.example/v1")
		if err != nil {
			t.Fatal(err)
		}
		return l
	}
	list()
	parsed := list()
	if list() != parsed || requests != 1 {
		t.Errorf("a file that did not change was parsed twice, or asked for %d times", requests)
	}

	file := filepath.Join(dir, "a.example/v1/serverresources.json")
	changed := `{"kind":"APIResourceList","apiVersion":"v1","groupVersion":"a.example/v1","resources":[{"name":"others","kind":"Other"}]}`
	if err := os.WriteFile(file, []byte(changed), 0o600); err != nil {
		t.Fatal(err)
	}
	if l := list(); l.APIResources[0].Name != "others" {
		t.Errorf("got %v from a file that changed", l)
	}

	if err := os.Remove(file); err != nil {
		t.Fatal(err)
	}
	if l := list(); l.APIResources[0].Name != "things" || requests != 2 {
		t.Errorf("got %v without the file, after %d requests", l, requests)
	}

	old := time.Now().Add(-2 * time.Hour)
	if err := os.Chtimes(file, old, old); err != nil {
		t.Fatal(err)
	}
	if list(); requests != 3 {
		t.Errorf("used an expired file, %d requests", requests)
	}
}
