package main

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

// leaseServer has the one Lease and the pods of the kube-apiserver.
type leaseServer struct {
	mu      sync.Mutex
	lease   *lease
	version int
	pods    map[string]bool
	cut     map[string]bool // pods without a connection
}

func (s *leaseServer) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.cut[strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")] {
		w.WriteHeader(http.StatusBadGateway)
		return
	}
	if _, pod, ok := strings.Cut(r.URL.Path, "/pods/"); ok {
		if !s.pods[pod] {
			w.WriteHeader(http.StatusNotFound)
		}
		return
	}
	if r.Method != http.MethodGet {
		var l lease
		if err := json.NewDecoder(r.Body).Decode(&l); err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		if r.Method == http.MethodPost && s.lease != nil || r.Method == http.MethodPut && l.Metadata["resourceVersion"] != strconv.Itoa(s.version) {
			w.WriteHeader(http.StatusConflict)
			return
		}
		s.version++
		l.Metadata["resourceVersion"] = strconv.Itoa(s.version)
		s.lease = &l
	}
	if s.lease == nil {
		w.WriteHeader(http.StatusNotFound)
		return
	}
	_ = json.NewEncoder(w).Encode(s.lease)
}

func (s *leaseServer) set(m map[string]bool, pod string, v bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	m[pod] = v
}

func TestLeader(t *testing.T) {
	s := &leaseServer{pods: map[string]bool{"a": true, "b": true}, cut: map[string]bool{}}
	server := httptest.NewServer(s)
	defer server.Close()
	dir := t.TempDir()
	times := leaseTimes{every: 300 * time.Millisecond, deadline: 900 * time.Millisecond, expires: 1500 * time.Millisecond}
	// the command appends to its file while it runs
	start := func(pod string) (stop func(), done chan error) {
		ctx, cancel := context.WithCancel(t.Context())
		e := &elector{client: &http.Client{Transport: &http.Transport{}}, server: server.URL, namespace: "ns", name: "l", id: pod, times: times,
			token: func() (string, error) { return pod, nil }}
		done = make(chan error, 1)
		go func() {
			done <- e.run(ctx, exec.Command("sh", "-c", `while :; do echo >> "$0"; sleep 0.02; done`, filepath.Join(dir, pod)))
		}()
		return cancel, done
	}
	size := func(pod string) int64 {
		if st, err := os.Stat(filepath.Join(dir, pod)); err == nil {
			return st.Size()
		}
		return 0
	}
	works := func(pod string) bool {
		before := size(pod)
		time.Sleep(100 * time.Millisecond)
		return size(pod) > before
	}
	until := func(what string, pod string) time.Duration {
		t.Helper()
		from := time.Now()
		for !works(pod) {
			if time.Since(from) > 5*time.Second {
				t.Fatalf("%s: %s does not work", what, pod)
			}
		}
		return time.Since(from)
	}

	stopA, doneA := start("a")
	until("the first", "a")
	stopB, doneB := start("b")
	time.Sleep(2 * times.expires)
	if !works("a") || size("b") > 0 {
		t.Fatal("a renews its lease, and b has to wait")
	}

	// a loses its connection: its command ends before b starts
	s.set(s.cut, "a", true)
	select {
	case err := <-doneA:
		if err == nil || size("b") > 0 {
			t.Fatalf("%v, b wrote %d", err, size("b"))
		}
	case <-time.After(5 * time.Second):
		t.Fatal("a goes on without a connection")
	}
	if works("a") {
		t.Fatal("the command of a still runs")
	}
	until("after the lease of a expired", "b")
	stopA()

	// b stops and gives the lease back
	s.set(s.cut, "a", false)
	stopA, doneA = start("a")
	time.Sleep(times.every)
	stopB()
	if err := <-doneB; err != nil {
		t.Fatal(err)
	}
	if d := until("after b gave it back", "a"); d > times.expires {
		t.Errorf("it took %s", d)
	}

	// the pod of a is gone, and nobody gave the lease back
	s.set(s.cut, "a", true)
	<-doneA
	stopA()
	s.set(s.pods, "a", false)
	stopB, doneB = start("b")
	if d := until("after the pod of a is gone", "b"); d > times.every+200*time.Millisecond {
		t.Errorf("it took %s", d)
	}

	// the Lease is gone, as after a reload of the page: b ends at once, and gets a new one
	s.mu.Lock()
	s.lease = nil
	s.version++
	s.mu.Unlock()
	if err := <-doneB; !errors.Is(err, errLeaseLost) {
		t.Fatal(err)
	}
	stopB()
	stopB, doneB = start("b")
	until("with a new Lease", "b")

	// somebody else has the lease
	s.mu.Lock()
	s.lease.Spec.HolderIdentity = "c"
	s.version++
	s.lease.Metadata["resourceVersion"] = strconv.Itoa(s.version)
	s.mu.Unlock()
	if err := <-doneB; !errors.Is(err, errLeaseLost) {
		t.Fatal(err)
	}
	stopB()
}

// The answer to a renewal gets lost: the pod keeps its lease.
func TestRenewAfterConflict(t *testing.T) {
	s := &leaseServer{pods: map[string]bool{}, cut: map[string]bool{}}
	server := httptest.NewServer(s)
	defer server.Close()
	e := &elector{client: server.Client(), server: server.URL, namespace: "ns", name: "l", id: "a", times: defaultLeaseTimes,
		token: func() (string, error) { return "a", nil }}
	if ok, err := e.acquire(t.Context()); !ok || err != nil {
		t.Fatal(ok, err)
	}
	old := *e.held
	old.Metadata = map[string]any{"resourceVersion": "1"}
	if err := e.renew(t.Context()); err != nil {
		t.Fatal(err)
	}
	e.held = &old
	if err := e.renew(t.Context()); err != nil {
		t.Fatal(err)
	}
	e.renewed = time.Now().Add(-defaultLeaseTimes.deadline - time.Second)
	if !e.late() {
		t.Error("not late")
	}
}
