package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	corev1 "k8s.io/api/core/v1"
	probehttp "k8s.io/kubernetes/pkg/probe/http"
	"k8s.io/utils/ptr"
)

// Lifecycle hooks and the end of a pod, as the kubelet does it
// (pkg/kubelet/kuberuntime/kuberuntime_container.go): the preStop hook, the
// stop signal of the image, SIGKILL after the grace period, the sidecars
// after the containers.

// minGrace is what a container gets at least between its stop signal and
// SIGKILL (minimumGracePeriodInSeconds of the kubelet).
const minGrace = 2 * time.Second

// defaultGrace is terminationGracePeriodSeconds of a pod without one.
const defaultGrace = 30 * time.Second

// podGrace is the grace period of pod: of its deletion, or of its spec.
func podGrace(pod *corev1.Pod) time.Duration {
	switch {
	case pod.DeletionGracePeriodSeconds != nil:
		return time.Duration(*pod.DeletionGracePeriodSeconds) * time.Second
	case pod.Spec.TerminationGracePeriodSeconds != nil:
		return time.Duration(*pod.Spec.TerminationGracePeriodSeconds) * time.Second
	}
	return defaultGrace
}

// grace is a period that can become shorter: a second kubectl delete with
// --grace-period or --now.
type grace struct {
	context.Context // ends with the period
	end             context.CancelFunc
	timer           *time.Timer
	mu              sync.Mutex
	until           time.Time
}

func newGrace(d time.Duration) *grace {
	ctx, cancel := context.WithCancel(context.Background())
	return &grace{Context: ctx, end: cancel, timer: time.AfterFunc(d, cancel), until: time.Now().Add(d)}
}

// shorten ends the period after d, if it does not end sooner.
func (g *grace) shorten(d time.Duration) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if t := time.Now().Add(d); t.Before(g.until) && g.timer.Stop() {
		g.until = t
		g.timer.Reset(d)
	}
}

// shutdown is the end of all containers of a pod.
type shutdown struct {
	grace *grace
	done  chan struct{} // the containers ended
}

// shutdown ends the containers that run in the VM and returns once they
// are gone. A second call waits for the first one, with the shorter of the
// two periods. No container starts anymore.
func (tp *tabPod) shutdown(d time.Duration) {
	tp.mu.Lock()
	if s := tp.down; s != nil {
		tp.mu.Unlock()
		s.grace.shorten(d)
		<-s.done
		return
	}
	s := &shutdown{grace: newGrace(d), done: make(chan struct{})}
	tp.down = s
	v, _ := tp.w.(*vmPod)
	var up []*tabCtr
	for _, c := range tp.ctrs {
		if c.up {
			up = append(up, c)
		}
	}
	tp.mu.Unlock()
	defer close(s.done)
	defer s.grace.end()
	if v == nil {
		return
	}
	// The sidecars get their signal after the containers, the last one
	// first; their events and preStop hooks come at once.
	slices.SortStableFunc(up, func(a, b *tabCtr) int {
		switch {
		case a.sidecar && b.sidecar:
			return slices.Index(tp.ctrs, b) - slices.Index(tp.ctrs, a)
		case a.sidecar:
			return 1
		case b.sidecar:
			return -1
		}
		return 0
	})
	var wg sync.WaitGroup
	for i, c := range up {
		var before []*tabCtr
		if c.sidecar {
			before = up[:i]
		}
		wg.Go(func() { tp.killCtr(s.grace, v, c, "Stopping container "+c.spec.Name, before) })
	}
	wg.Wait()
}

// killCtr stops the run of c that is up: the event with msg, the preStop
// hook, the stop signal once the containers in before ended, and SIGKILL
// when the period g is over. It returns once the container ended.
func (tp *tabPod) killCtr(g *grace, v *vmPod, c *tabCtr, msg string, before []*tabCtr) {
	tp.mu.Lock()
	up, ended := c.up, c.ended
	if c.live != nil {
		// no liveness and startup probes anymore; the readiness probe goes
		// on, so that a container that drains leaves its Services
		c.live()
	}
	tp.mu.Unlock()
	if !up {
		return
	}
	c.event(corev1.EventTypeNormal, "Killing", msg)
	if l := c.spec.Lifecycle; l != nil && l.PreStop != nil && g.Err() == nil {
		ctx, cancel := context.WithCancel(g)
		go func() {
			select {
			case <-ended:
				cancel()
			case <-ctx.Done():
			}
		}()
		hook := make(chan error, 1)
		go func() { hook <- tp.runHook(ctx, v, c, l.PreStop) }()
		select {
		case err := <-hook:
			if err != nil && ctx.Err() == nil {
				c.event(corev1.EventTypeWarning, "FailedPreStopHook", "PreStopHook failed")
			}
		case <-ctx.Done():
		}
		cancel()
	}
	for _, b := range before {
		tp.mu.Lock()
		ch := b.ended
		tp.mu.Unlock()
		select {
		case <-ch:
		case <-g.Done():
		}
	}
	select {
	case <-ended:
		return
	default:
	}
	v.kill(c, tp.stopSignal(c))
	least := time.After(minGrace)
	select {
	case <-ended:
		return
	case <-g.Done():
	}
	select {
	case <-ended:
		return
	case <-least:
	}
	v.kill(c, 9)
	select {
	case <-ended:
	case <-time.After(minGrace): // the VM does not answer: it ends anyway
	}
}

// signals are the names of an image config or a pod, with the numbers of
// Linux on arm64.
var signals = map[string]int{
	"HUP": 1, "INT": 2, "QUIT": 3, "ILL": 4, "TRAP": 5, "ABRT": 6, "BUS": 7, "FPE": 8, "KILL": 9, "USR1": 10,
	"SEGV": 11, "USR2": 12, "PIPE": 13, "ALRM": 14, "TERM": 15, "STKFLT": 16, "CHLD": 17, "CONT": 18, "STOP": 19,
	"TSTP": 20, "TTIN": 21, "TTOU": 22, "URG": 23, "XCPU": 24, "XFSZ": 25, "VTALRM": 26, "PROF": 27, "WINCH": 28,
	"IO": 29, "PWR": 30, "SYS": 31, "RTMIN": 34, "RTMAX": 64,
}

// parseSignal reads SIGQUIT, QUIT, 3 or SIGRTMIN+3. It returns 0 for
// anything else.
func parseSignal(s string) int {
	if n, err := strconv.Atoi(s); err == nil {
		if n < 1 || n > 64 {
			return 0
		}
		return n
	}
	s = strings.TrimPrefix(strings.ToUpper(s), "SIG")
	name, plus := s, 0
	if i := strings.IndexAny(s, "+-"); i > 0 {
		n, err := strconv.Atoi(s[i:])
		if err != nil || !strings.HasPrefix(s, "RT") {
			return 0
		}
		name, plus = s[:i], n
	}
	n := signals[name] + plus
	if signals[name] == 0 || n > 64 || strings.HasPrefix(name, "RT") && n < 34 {
		return 0
	}
	return n
}

// stopSignal is the signal that stops c: of the pod, of the image, or
// SIGTERM.
func (tp *tabPod) stopSignal(c *tabCtr) int {
	if l := c.spec.Lifecycle; l != nil && l.StopSignal != nil {
		if n := parseSignal(string(*l.StopSignal)); n != 0 {
			return n
		}
	}
	tp.mu.Lock()
	defer tp.mu.Unlock()
	if c.imageStop != 0 {
		return c.imageStop
	}
	return 15
}

// runHook runs a postStart or preStop hook of c.
func (tp *tabPod) runHook(ctx context.Context, v *vmPod, c *tabCtr, h *corev1.LifecycleHandler) error {
	switch {
	case h.Exec != nil:
		var out bytes.Buffer
		return v.exec(ctx, c, h.Exec.Command, nil, &out, &out)
	case h.HTTPGet != nil:
		return tp.httpHook(ctx, v, c, h.HTTPGet)
	case h.Sleep != nil:
		select {
		case <-ctx.Done():
			return errors.New("container terminated before sleep hook finished")
		case <-time.After(time.Duration(h.Sleep.Seconds) * time.Second):
			return nil
		}
	}
	return fmt.Errorf("invalid handler: %v", h)
}

// httpHook sends the request of a hook. Any answer counts as success, as
// with the kubelet.
func (tp *tabPod) httpHook(ctx context.Context, v *vmPod, c *tabCtr, get *corev1.HTTPGetAction) error {
	if get.Host != "" && get.Host != tp.ip {
		return fmt.Errorf("the tab node reaches only the pod, not %s", get.Host)
	}
	req, err := probehttp.NewRequestForHTTPGetAction(get, &c.spec, tp.ip, "lifecycle")
	if err != nil {
		return err
	}
	client := &http.Client{Transport: tp.transport(v)}
	resp, err := client.Do(req.WithContext(ctx))
	if err != nil {
		return err
	}
	return resp.Body.Close()
}

func (c *tabCtr) hasPostStart() bool {
	return c.spec.Lifecycle != nil && c.spec.Lifecycle.PostStart != nil && c.kind != ctrEphemeral
}

// postStart runs the postStart hook of c and tells the loop of the pod when
// it is done. A hook that fails ends the container, which starts again by
// its restart policy.
func (tp *tabPod) postStart(v *vmPod, c *tabCtr) {
	tp.mu.Lock()
	run, ended := c.run, c.ended
	tp.mu.Unlock()
	ctx, cancel := context.WithCancel(tp.ctx)
	defer cancel()
	go func() {
		select {
		case <-ended:
			cancel()
		case <-ctx.Done():
		}
	}()
	err := tp.runHook(ctx, v, c, c.spec.Lifecycle.PostStart)
	if err == nil && ctx.Err() == nil {
		tp.post(podEvent{kind: "poststart", gen: v.gen, ctr: c, run: run})
		return
	}
	if tp.ctx.Err() != nil {
		return
	}
	c.event(corev1.EventTypeWarning, "FailedPostStartHook", "PostStartHook failed")
	g := newGrace(podGrace(tp.pod))
	defer g.end()
	tp.killCtr(g, v, c, "FailedPostStartHook", nil)
}

// deadline ends the pod activeDeadlineSeconds after its start. pod is the
// newest version: the field may change while the pod runs.
func (tp *tabPod) deadline(pod *corev1.Pod) {
	tp.mu.Lock()
	defer tp.mu.Unlock()
	d := pod.Spec.ActiveDeadlineSeconds
	if ptr.Equal(d, tp.expires) {
		return
	}
	tp.expires = d
	if tp.expiry != nil {
		tp.expiry.Stop()
	}
	if d != nil {
		tp.expiry = time.AfterFunc(time.Until(tp.started.Add(time.Duration(*d)*time.Second)), tp.expired)
	}
}

// expired fails the pod, as the kubelet does it (pkg/kubelet/active_deadline.go).
func (tp *tabPod) expired() {
	tp.fail(corev1.EventTypeNormal, "DeadlineExceeded", "Pod was active on the node longer than the specified deadline", podGrace(tp.pod))
}

// fail ends a pod that did not end on its own. It reports whether it did.
func (tp *tabPod) fail(eventType, reason, message string, grace time.Duration) bool {
	tp.mu.Lock()
	if tp.down != nil || tp.ctx.Err() != nil || tp.phase == corev1.PodSucceeded || tp.phase == corev1.PodFailed {
		tp.mu.Unlock()
		return false
	}
	tp.phase, tp.reason, tp.message = corev1.PodFailed, reason, message
	tp.mu.Unlock()
	tp.event(eventType, reason, message)
	tp.shutdown(grace)
	tp.stop("", "")
	tp.update()
	return true
}

// terminationMessage is what c tells about its end: what it wrote into the
// file at terminationMessagePath, or the end of its log.
func (c *tabCtr) terminationMessage(code int, file string, logs *logBuffer) string {
	if file == "" && code != 0 && c.spec.TerminationMessagePolicy == corev1.TerminationMessageFallbackToLogsOnError {
		return logs.tail(80, 2048)
	}
	return file
}
