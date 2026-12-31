package main

import (
	"context"
	"io"
	"strings"
	"syscall/js"
	"time"
)

// warmFlag marks the worker (or the tab) that is warm. It is a property of
// the global object and not a variable of Go: a hibernated control plane
// (web/src/hibernate.ts) goes on in a new worker, without the compiled code.
const warmFlag = "tabernetesWarm"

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
// first `kubectl run` of a visit runs thousands of functions that the boot
// did not need: kubectl itself, the validation and the admission of a pod,
// the token of its service account. The tab asks for it at the first key or
// when the pointer comes into the terminal (web/src/terminal.ts), so it is done
// before the command line is, and who only reads the page does not pay. The
// commands change nothing: dry runs, and a token that nobody gets.
func (s *session) warmUp() {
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
		if !s.quiet() {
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
func (s *session) quiet() bool {
	const tick = 20 * time.Millisecond
	for n := 0; n < 3; n++ {
		t := time.Now()
		time.Sleep(tick)
		if !s.sh.mu.TryLock() {
			return false
		}
		s.sh.mu.Unlock()
		if time.Since(t) > tick+tick/2 {
			n = -1
		}
	}
	return true
}
