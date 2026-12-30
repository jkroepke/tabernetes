package main

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/tools/cache"
)

// Each new connection to a pod on a node with Docker looks for the pod, and so
// does each packet of a UDP flow that goes nowhere. The informer has the answer,
// and many pods that it does not know yet do not wait for a rate limit.
func TestFindPodManyTimes(t *testing.T) {
	asked := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		asked++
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
	find := func(ip, want string) {
		t.Helper()
		start := time.Now()
		for range 40 {
			if pod, err := findPod(t.Context(), cs, ip); err != nil || pod.Name != want {
				t.Fatal(pod, err)
			}
		}
		if d := time.Since(start); d > 3*time.Second {
			t.Errorf("40 lookups of %s took %s", ip, d)
		}
	}
	find("10.244.1.3", "web")

	pods := cache.NewIndexer(cache.MetaNamespaceKeyFunc, cache.Indexers{byPodIP: func(o any) ([]string, error) {
		return []string{o.(*corev1.Pod).Status.PodIP}, nil
	}})
	for name, status := range map[string]corev1.PodStatus{
		"known":    {Phase: corev1.PodRunning, PodIP: "10.244.1.4"},
		"starting": {Phase: corev1.PodPending, PodIP: "10.244.1.5"},
	} {
		if err := pods.Add(&corev1.Pod{ObjectMeta: metav1.ObjectMeta{Name: name}, Status: status}); err != nil {
			t.Fatal(err)
		}
	}
	// a test before this one may have started it, and it ends without a cluster
	_, _ = clusterNet(t.Context())
	oldCache, oldErr, oldDone := clusterCacheV, clusterCacheErr, clusterCacheDone
	defer func() { clusterCacheV, clusterCacheErr, clusterCacheDone = oldCache, oldErr, oldDone }()
	clusterCacheV, clusterCacheErr, clusterCacheDone = &clusterCache{pods: pods}, nil, make(chan struct{})
	close(clusterCacheDone)
	asked = 0
	find("10.244.1.4", "known")
	if asked != 0 {
		t.Errorf("%d requests for a pod that the informer knows", asked)
	}
	find("10.244.1.5", "web")
	if asked != 40 {
		t.Errorf("%d requests for a pod that was not running yet, want 40", asked)
	}
}

// The name of a joined node comes without a request to the API server.
func TestJoinedNodeAt(t *testing.T) {
	nodesMu.Lock()
	old := nodes
	nodes = map[string]*joinedNode{"node-1": {name: "node-1", ip: "100.80.0.2"}, "node-2": {name: "node-2", ip: "100.80.0.3"}}
	nodesMu.Unlock()
	defer func() {
		nodesMu.Lock()
		nodes = old
		nodesMu.Unlock()
	}()
	for ip, want := range map[string]string{"100.80.0.2": "node-1", "100.80.0.3": "node-2", "100.80.0.4": ""} {
		if got := joinedNodeAt(ip); got != want {
			t.Errorf("node at %s: %q, want %q", ip, got, want)
		}
	}
	if got := nodeNameAt("100.80.0.3"); got != "node-2" {
		t.Errorf("nodeNameAt: %q", got)
	}
}
