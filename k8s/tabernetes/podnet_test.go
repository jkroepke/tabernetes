package main

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// Each new connection to a pod on a node with Docker looks for the pod: many of
// them do not wait for a rate limit.
func TestFindPodManyTimes(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		fmt.Fprint(w, `{"apiVersion":"v1","kind":"PodList","items":[{"metadata":{"name":"web"},"status":{"phase":"Running","podIP":"10.244.1.3"}}]}`)
	}))
	defer srv.Close()
	file := filepath.Join(t.TempDir(), "kubeconfig")
	config := fmt.Sprintf(`{"apiVersion":"v1","kind":"Config","current-context":"a","contexts":[{"name":"a","context":{"cluster":"a"}}],"clusters":[{"name":"a","cluster":{"server":%q}}]}`, srv.URL)
	if err := os.WriteFile(file, []byte(config), 0o600); err != nil {
		t.Fatal(err)
	}
	_, cs, err := newPodNetClient(file)
	if err != nil {
		t.Fatal(err)
	}
	start := time.Now()
	for range 40 {
		if pod, err := findPod(t.Context(), cs, "10.244.1.3"); err != nil || pod.Name != "web" {
			t.Fatal(pod, err)
		}
	}
	if d := time.Since(start); d > 3*time.Second {
		t.Errorf("40 lookups took %s", d)
	}
}
