package main

import (
	"context"
	"fmt"
	"testing"
	"time"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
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
