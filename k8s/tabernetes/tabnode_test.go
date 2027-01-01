package main

import (
	"context"
	"fmt"
	"slices"
	"strconv"
	"syscall/js"
	"testing"
	"time"

	coordinationv1 "k8s.io/api/coordination/v1"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/util/intstr"
	apiwatch "k8s.io/apimachinery/pkg/watch"
	"k8s.io/client-go/kubernetes/fake"
	k8stesting "k8s.io/client-go/testing"
	podutil "k8s.io/kubernetes/pkg/api/v1/pod"
)

func TestLogBuffer(t *testing.T) {
	b := newLogBuffer()
	fmt.Fprint(b, "one\ntw")
	lines, next, more := b.since(0)
	if len(lines) != 1 || lines[0].text != "one" || next != 1 {
		t.Fatalf("since(0) = %v, %d", lines, next)
	}
	fmt.Fprint(b, "o\n")
	select {
	case <-more:
	default:
		t.Fatal("no wake after a new line")
	}
	if lines, next, _ = b.since(next); len(lines) != 1 || lines[0].text != "two" || next != 2 {
		t.Fatalf("since(1) = %v, %d", lines, next)
	}
	// Old lines go, the numbers stay.
	for i := range 6000 {
		fmt.Fprintln(b, i)
	}
	lines, next, _ = b.since(next)
	if next != 6002 || len(lines) != 4000 || lines[len(lines)-1].text != "5999" {
		t.Fatalf("after 6000 lines: %d lines, next %d", len(lines), next)
	}
	if lines, _, _ = b.since(6001); len(lines) != 1 || lines[0].text != "5999" {
		t.Fatalf("since(6001) = %v", lines)
	}
}

func TestLogBufferFinish(t *testing.T) {
	t.Parallel()
	b := newLogBuffer()
	fmt.Fprint(b, "one\ntwo")
	_, next, more := b.since(0)
	b.finish()
	b.finish() // stopping an already completed pod must be safe
	select {
	case <-b.done:
	default:
		t.Fatal("the container log did not end")
	}
	select {
	case <-more:
	default:
		t.Fatal("followers were not woken")
	}
	lines, _, _ := b.since(next)
	if len(lines) != 1 || lines[0].text != "two" || !lines[0].partial {
		t.Fatalf("final fragment = %v", lines)
	}
	if _, err := b.Write([]byte("late output")); err == nil {
		t.Fatal("accepted output after the container ended")
	}
}

// The browser of a node does not answer for a while: its probes say nothing about the containers, and the node and
// its pods are ready again afterwards.
func TestAway(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	pod := &corev1.Pod{ObjectMeta: metav1.ObjectMeta{Name: "web", Namespace: "default", UID: "1"}, Spec: corev1.PodSpec{Containers: []corev1.Container{{Name: "c", Image: "a"}}}}
	n, _ := fakeNode(t, pod)
	n.setAway(false)
	if n.away() != nil {
		t.Fatal("away from the start")
	}
	n.setAway(true)
	n.setAway(true)
	back := n.away()
	if back == nil {
		t.Fatal("not away")
	}

	tp := n.newPod(pod)
	failed := make(chan bool, 1)
	go tp.probeLoop(ctx, nil, tp.ctrs[0], "Liveness", &corev1.Probe{PeriodSeconds: 1, FailureThreshold: 2}, func(ok bool) bool { // a probe without a handler fails
		failed <- ok
		return true
	})
	select {
	case <-failed:
		t.Fatal("a probe counted while the browser did not answer")
	case <-time.After(2500 * time.Millisecond):
	}
	n.setAway(false)
	select {
	case <-back:
	default:
		t.Fatal("nobody was told that it is back")
	}
	start := time.Now()
	select {
	case <-failed:
		if time.Since(start) < 900*time.Millisecond {
			t.Error("a failure from before counts")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the probes do not go on")
	}
}

// The times of the probes are the ones of the kubelet: the delay counts from the start of the container, and the
// period from the start of the probe before.
func TestProbeTimes(t *testing.T) {
	pod := &corev1.Pod{ObjectMeta: metav1.ObjectMeta{Name: "web", Namespace: "default", UID: "1"}, Spec: corev1.PodSpec{Containers: []corev1.Container{{Name: "c", Image: "a"}}}}
	n, _ := fakeNode(t, pod)
	tp := n.newPod(pod)
	// a probe that takes as long as its timeout: nobody answers
	dials := make(chan time.Time, 10)
	connect := js.FuncOf(func(js.Value, []js.Value) any { dials <- time.Now(); return map[string]any{} })
	defer connect.Release()
	v := &vmPod{tp: tp, gone: make(chan struct{}), h: js.ValueOf(map[string]any{"connect": connect})}
	tp.ctrs[0].runAt = time.Now().Add(-1500 * time.Millisecond) // the startup probe took this long
	start := time.Now()
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	p := &corev1.Probe{InitialDelaySeconds: 2, PeriodSeconds: 2, TimeoutSeconds: 1, ProbeHandler: corev1.ProbeHandler{TCPSocket: &corev1.TCPSocketAction{Port: intstr.FromInt32(80)}}}
	go tp.probeLoop(ctx, v, tp.ctrs[0], "Liveness", p, func(bool) bool { return false })
	for _, want := range []time.Duration{500 * time.Millisecond, 2500 * time.Millisecond} {
		select {
		case at := <-dials:
			if d := at.Sub(start); d < want-50*time.Millisecond || d > want+400*time.Millisecond {
				t.Errorf("a probe after %v, want %v", d, want)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("no probe")
		}
	}
}

func TestReturned(t *testing.T) {
	ctx := t.Context()
	pod := &corev1.Pod{ObjectMeta: metav1.ObjectMeta{Name: "web", Namespace: "default", UID: "1"}, Spec: corev1.PodSpec{Containers: []corev1.Container{{Name: "c", Image: "a"}}}}
	n, _ := fakeNode(t, pod)
	node := n.node()
	for i := range node.Status.Conditions {
		node.Status.Conditions[i].Status = corev1.ConditionUnknown
	}
	if _, err := n.cs.CoreV1().Nodes().Create(ctx, node, metav1.CreateOptions{}); err != nil {
		t.Fatal(err)
	}
	tp := n.newPod(pod)
	n.pods["1"] = tp
	tp.phase = corev1.PodRunning
	tp.setRunning(tp.ctrs[0], "", "vm")
	ready := func() corev1.ConditionStatus {
		p, err := n.cs.CoreV1().Pods("default").Get(ctx, "web", metav1.GetOptions{})
		if err != nil {
			t.Fatal(err)
		}
		_, c := podutil.GetPodCondition(&p.Status, corev1.PodReady)
		return c.Status
	}
	if ready() != corev1.ConditionTrue {
		t.Fatal("the pod is not ready")
	}
	// as the node lifecycle controller does
	p, _ := n.cs.CoreV1().Pods("default").Get(ctx, "web", metav1.GetOptions{})
	_, c := podutil.GetPodCondition(&p.Status, corev1.PodReady)
	c.Status = corev1.ConditionFalse
	if _, err := n.cs.CoreV1().Pods("default").UpdateStatus(ctx, p, metav1.UpdateOptions{}); err != nil {
		t.Fatal(err)
	}
	n.returned(ctx)
	for end := time.Now().Add(3 * time.Second); ready() != corev1.ConditionTrue; time.Sleep(10 * time.Millisecond) {
		if time.Now().After(end) {
			t.Fatal("the pod is still not ready")
		}
	}
	got, err := n.cs.CoreV1().Nodes().Get(ctx, n.name, metav1.GetOptions{})
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range got.Status.Conditions {
		if c.Type == corev1.NodeReady && c.Status != corev1.ConditionTrue {
			t.Errorf("the node is not ready: %v", c)
		}
	}
}

// A heartbeat is one request, and what somebody else did to the lease does not
// stop it.
func TestRenewLease(t *testing.T) {
	ctx, name := t.Context(), "tab-1"
	cs := fake.NewClientset(&corev1.Node{ObjectMeta: metav1.ObjectMeta{Name: name, UID: "u"}})
	leases := cs.CoordinationV1().Leases(corev1.NamespaceNodeLease)
	conflict := false
	cs.PrependReactor("update", "leases", func(k8stesting.Action) (bool, runtime.Object, error) {
		if !conflict {
			return false, nil, nil
		}
		conflict = false
		return true, nil, apierrors.NewConflict(schema.GroupResource{Resource: "leases"}, name, nil)
	})
	var last *coordinationv1.Lease
	renew := func(verbs ...string) {
		t.Helper()
		cs.ClearActions()
		before := time.Now().Add(-time.Millisecond)
		l, err := renewLease(ctx, cs, name, last)
		if err != nil {
			t.Fatal(err)
		}
		last = l
		var got []string
		for _, a := range cs.Actions() {
			got = append(got, a.GetVerb())
		}
		if !slices.Equal(got, verbs) {
			t.Errorf("requests %v, want %v", got, verbs)
		}
		if l, err = leases.Get(ctx, name, metav1.GetOptions{}); err != nil || l.Spec.RenewTime.Time.Before(before) || *l.Spec.HolderIdentity != name || l.OwnerReferences[0].UID != "u" {
			t.Fatalf("lease %+v, %v", l, err)
		}
	}
	renew("get", "get", "create") // the second one is the node
	renew("update")
	renew("update")
	conflict = true
	renew("update", "get", "update")
	renew("update")
	if err := leases.Delete(ctx, name, metav1.DeleteOptions{}); err != nil {
		t.Fatal(err)
	}
	renew("update", "get", "get", "create")
	last = nil // a new start of the page
	renew("get", "update")
}

// The pod CIDR comes with a change of the node, which may be there before the watch.
func TestWaitPodCIDR(t *testing.T) {
	cs, w := fake.NewClientset(), apiwatch.NewFake()
	cs.PrependWatchReactor("nodes", func(a k8stesting.Action) (bool, apiwatch.Interface, error) {
		r := a.(k8stesting.WatchAction).GetWatchRestrictions()
		if r.ResourceVersion != "5" || r.Fields.String() != "metadata.name=tab-1" {
			t.Errorf("watch of %+v", r)
		}
		return true, w, nil
	})
	n := &tabNode{name: "tab-1", cs: cs}
	node := &corev1.Node{ObjectMeta: metav1.ObjectMeta{Name: "tab-1", ResourceVersion: "6"}}
	with := node.DeepCopy()
	with.ResourceVersion, with.Spec.PodCIDR = "7", "10.244.3.0/24"
	go func() { w.Modify(node); w.Modify(with) }()
	if cidr, err := n.waitPodCIDR(t.Context(), "5"); err != nil || cidr != "10.244.3.0/24" {
		t.Errorf("CIDR %q, %v", cidr, err)
	}
	w = apiwatch.NewFake()
	go w.Delete(with)
	if cidr, err := n.waitPodCIDR(t.Context(), "5"); err == nil {
		t.Errorf("a deleted node has the CIDR %q", cidr)
	}
}

// A status is one request, and what somebody else wrote to the pod meanwhile stays.
func TestUpdateStatus(t *testing.T) {
	ctx := t.Context()
	pod := &corev1.Pod{ObjectMeta: metav1.ObjectMeta{Name: "web", Namespace: "default", UID: "1", ResourceVersion: "1"}, Spec: corev1.PodSpec{Containers: []corev1.Container{{Name: "c", Image: "a"}}}}
	n, _ := fakeNode(t, pod.DeepCopy())
	cs := n.cs.(*fake.Clientset)
	// resource versions as in kube-apiserver
	gvr, rev := corev1.SchemeGroupVersion.WithResource("pods"), 1
	store := func(p *corev1.Pod) *corev1.Pod {
		rev++
		p = p.DeepCopy()
		p.ResourceVersion = strconv.Itoa(rev)
		if err := cs.Tracker().Update(gvr, p, p.Namespace); err != nil {
			t.Fatal(err)
		}
		return p
	}
	stored := func() *corev1.Pod {
		o, err := cs.Tracker().Get(gvr, "default", "web")
		if err != nil {
			t.Fatal(err)
		}
		return o.(*corev1.Pod).DeepCopy()
	}
	cs.PrependReactor("update", "pods", func(a k8stesting.Action) (bool, runtime.Object, error) {
		p, old := a.(k8stesting.UpdateAction).GetObject().(*corev1.Pod), stored()
		if p.ResourceVersion != old.ResourceVersion || p.UID != old.UID {
			return true, nil, apierrors.NewConflict(schema.GroupResource{Resource: "pods"}, p.Name, nil)
		}
		return true, store(p), nil
	})
	tp := n.newPod(pod)
	n.pods["1"] = tp
	update := func(verbs ...string) {
		t.Helper()
		cs.ClearActions()
		tp.update()
		var got []string
		for _, a := range cs.Actions() {
			got = append(got, a.GetVerb())
		}
		if !slices.Equal(got, verbs) {
			t.Errorf("requests %v, want %v", got, verbs)
		}
		if p, _ := n.cs.CoreV1().Pods("default").Get(ctx, "web", metav1.GetOptions{}); p.UID == tp.uid && p.Status.Phase != tp.phase {
			t.Errorf("phase %s, want %s", p.Status.Phase, tp.phase)
		}
	}
	update("update")
	tp.phase = corev1.PodRunning
	tp.ctrs[0].status.State = corev1.ContainerState{Running: &corev1.ContainerStateRunning{}}
	update("update")

	gate := func(s corev1.ConditionStatus) *corev1.Pod {
		p := stored()
		p.Status.Conditions = append(slices.DeleteFunc(p.Status.Conditions, func(c corev1.PodCondition) bool { return c.Type == "gate" }), corev1.PodCondition{Type: "gate", Status: s})
		return store(p)
	}
	has := func(want corev1.ConditionStatus) {
		t.Helper()
		p := stored()
		if _, c := podutil.GetPodCondition(&p.Status, "gate"); c == nil || c.Status != want {
			t.Errorf("the condition of somebody else is %v, want %s", c, want)
		}
	}
	gate(corev1.ConditionTrue) // the node does not know of it yet
	update("update", "get", "update")
	has(corev1.ConditionTrue)
	seen := gate(corev1.ConditionFalse)
	n.sync(seen) // the informer told it
	update("update")
	has(corev1.ConditionFalse)
	n.sync(seen) // an old one does not count
	update("update")
	if len(pod.Status.Conditions) != 0 || len(seen.Status.Conditions) == 0 || seen.ResourceVersion == stored().ResourceVersion {
		t.Error("an object of the informer changed")
	}

	other := stored()
	other.UID = "2" // a new pod with the same name
	other.Status = corev1.PodStatus{}
	store(other)
	update("update", "get")
	if p := stored(); p.Status.Phase != "" {
		t.Errorf("the status of another pod was written: %s", p.Status.Phase)
	}
}
