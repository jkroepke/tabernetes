package main

import (
	"context"
	"io"
	"runtime"
	"runtime/debug"
	"strings"
	"sync/atomic"
	"syscall/js"
	"time"
)

// warmFlag marks the worker (or the tab) that is warm. It is a property of
// the global object and not a variable of Go: a hibernated control plane
// (web/src/hibernate.ts) goes on in a new worker, without the compiled code.
const warmFlag = "tabernetesWarm"

// settled is true once a session took care of the garbage of the boot.
var settled atomic.Bool

// settle does what else would hold up the first commands of a visitor, once
// the controllers have started and Go is idle: it warms up, and then collects
// the garbage of both the boot and that. A collection comes by chance
// otherwise, and nothing else runs meanwhile.
func settle() {
	collect := !settled.Swap(true)
	if !collect && js.Global().Get(warmFlag).Truthy() {
		return
	}
	before := collections()
	const tick, calm = 200 * time.Millisecond, 5
	for quiet, deadline := 0, time.Now().Add(15*time.Second); quiet < calm; {
		start := time.Now()
		time.Sleep(tick)
		if time.Now().After(deadline) {
			return
		}
		// a timer is late while something else runs
		if quiet++; time.Since(start) > tick+20*time.Millisecond {
			quiet = 0
		}
	}
	warmUp()
	if !collect || collections() != before || havePods() || !quiet() {
		return
	}
	runtime.GC()
}

// collections is the number of garbage collections so far.
func collections() int64 {
	var s debug.GCStats
	debug.ReadGCStats(&s)
	return s.NumGC
}

// havePods tells whether a tab runs a pod.
func havePods() bool {
	for _, n := range tabNodes() {
		n.mu.Lock()
		pods := len(n.pods)
		n.mu.Unlock()
		if pods > 0 {
			return true
		}
	}
	return false
}

// warmPod is a pod for the warm-up, as a visitor has it in a file.
const warmPod = `
apiVersion: v1
kind: Pod
metadata: {name: warm-up, labels: {app: warm-up}}
spec:
  containers:
  - name: warm-up
    image: warm-up
    ports: [{containerPort: 80}]
    resources: {limits: {memory: 64Mi}}
`

// warmUp runs the code of a pod start before the user does. The browser
// compiles a function of the binary when it runs for the first time, and the
// first kubectl of a visit runs thousands of functions that the boot did not
// need: kubectl itself, the validation and the admission of a pod, the token of
// its service account. It runs once Go is idle after the start (settle), or at
// the first key in a terminal if that comes sooner (web/src/terminal.ts). The
// commands change nothing: dry runs, and a token that nobody gets.
func warmUp() {
	if js.Global().Get(warmFlag).Truthy() {
		return
	}
	js.Global().Set(warmFlag, true)
	// not the kubeconfig of the user, which may name another cluster
	config := []string{"--kubeconfig=" + p("admin.kubeconfig"), "--namespace=default"}
	for _, args := range [][]string{
		{"run", "warm-up", "--image=warm-up", "--dry-run=server"},
		{"create", "token", "default"},
		{"get", "pods"},
		{"apply", "--dry-run=server", "-f", "-"},
	} {
		if !quiet() {
			return
		}
		runKubectl(context.Background(), append(args, config...), strings.NewReader(warmPod), io.Discard, io.Discard)
	}
}

// quiet waits until Go has nothing to do: while the controllers start, a
// warm-up would only make them slower. js/wasm has one thread and no
// preemption, so a timer comes late while goroutines run. It returns false
// once a command line runs: that one goes first, and it compiles the rest
// itself.
func quiet() bool {
	const tick = 20 * time.Millisecond
	for n := 0; n < 3; n++ {
		t := time.Now()
		time.Sleep(tick)
		if commandRuns() {
			return false
		}
		if time.Since(t) > tick+tick/2 {
			n = -1
		}
	}
	return true
}

// commandRuns tells whether a command line runs in one of the tabs.
func commandRuns() bool {
	sessionsMu.Lock()
	defer sessionsMu.Unlock()
	for _, s := range sessions {
		if !s.sh.mu.TryLock() {
			return true
		}
		s.sh.mu.Unlock()
	}
	return false
}
