package main

import (
	"context"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	podutil "k8s.io/kubernetes/pkg/api/v1/pod"
	"k8s.io/utils/ptr"
)

func TestRestarts(t *testing.T) {
	rules := []corev1.ContainerRestartRule{{
		Action:    corev1.ContainerRestartRuleActionRestart,
		ExitCodes: &corev1.ContainerRestartRuleOnExitCodes{Operator: corev1.ContainerRestartRuleOnExitCodesOpIn, Values: []int32{42}},
	}}
	never, onFailure, always := corev1.ContainerRestartPolicyNever, corev1.ContainerRestartPolicyOnFailure, corev1.ContainerRestartPolicyAlways
	for _, c := range []struct {
		pod     corev1.RestartPolicy
		policy  *corev1.ContainerRestartPolicy
		rules   []corev1.ContainerRestartRule
		kind    ctrKind
		sidecar bool
		want    string // after the codes 0, 1 and 42
	}{
		{pod: corev1.RestartPolicyAlways, kind: ctrRegular, want: "true true true"},
		{pod: corev1.RestartPolicyOnFailure, kind: ctrRegular, want: "false true true"},
		{pod: corev1.RestartPolicyNever, kind: ctrRegular, want: "false false false"},
		{pod: corev1.RestartPolicyNever, policy: &onFailure, kind: ctrRegular, want: "false true true"},
		{pod: corev1.RestartPolicyNever, policy: &never, rules: rules, kind: ctrRegular, want: "false false true"},
		{pod: corev1.RestartPolicyAlways, policy: &never, kind: ctrRegular, want: "false false false"},
		{pod: corev1.RestartPolicyAlways, kind: ctrInit, want: "false true true"},
		{pod: corev1.RestartPolicyNever, kind: ctrInit, want: "false false false"},
		{pod: corev1.RestartPolicyNever, policy: &never, rules: rules, kind: ctrInit, want: "false false true"},
		{pod: corev1.RestartPolicyNever, policy: &always, kind: ctrInit, sidecar: true, want: "true true true"},
		{pod: corev1.RestartPolicyAlways, kind: ctrEphemeral, want: "false false false"},
	} {
		tp := &tabPod{spec: &corev1.PodSpec{RestartPolicy: c.pod}}
		ctr := &tabCtr{kind: c.kind, sidecar: c.sidecar, spec: corev1.Container{RestartPolicy: c.policy, RestartPolicyRules: c.rules}}
		if got := fmt.Sprint(tp.restarts(ctr, 0), tp.restarts(ctr, 1), tp.restarts(ctr, 42)); got != c.want {
			t.Errorf("%+v: %s", c, got)
		}
	}
}

// A sidecar whose exit code restarts all containers of the pod, and a
// readiness gate.
func TestRestartAllContainers(t *testing.T) {
	ctx := context.Background()
	pod := &corev1.Pod{ObjectMeta: metav1.ObjectMeta{Name: "ml", Namespace: "default", UID: "1"}}
	pod.Spec = corev1.PodSpec{
		RestartPolicy:      corev1.RestartPolicyNever,
		EnableServiceLinks: ptr.To(false),
		ReadinessGates:     []corev1.PodReadinessGate{{ConditionType: "example.com/gate"}},
		InitContainers: []corev1.Container{{Name: "setup", Image: "a"}, {
			Name: "watch", Image: "b", RestartPolicy: ptr.To(corev1.ContainerRestartPolicyAlways),
			RestartPolicyRules: []corev1.ContainerRestartRule{{
				Action:    corev1.ContainerRestartRuleActionRestartAllContainers,
				ExitCodes: &corev1.ContainerRestartRuleOnExitCodes{Operator: corev1.ContainerRestartRuleOnExitCodesOpIn, Values: []int32{88}},
			}},
		}},
		Containers: []corev1.Container{{Name: "main", Image: "c"}, {Name: "more", Image: "d"}},
	}
	n, host := fakeNode(t, pod)
	n.sync(pod)
	defer n.pods["1"].stop("", "")

	get := func() *corev1.Pod {
		p, err := n.cs.CoreV1().Pods("default").Get(ctx, "ml", metav1.GetOptions{})
		if err != nil {
			t.Fatal(err)
		}
		return p
	}
	seen := 0
	step := func(state string, want ...string) {
		t.Helper()
		var got []string
		var now string
		for range 200 {
			time.Sleep(10 * time.Millisecond)
			got = nil
			for i := seen; i < host.Get("lines").Length(); i++ {
				got = append(got, host.Get("lines").Index(i).String())
			}
			p := get()
			now = string(p.Status.Phase)
			for _, s := range slices.Concat(p.Status.InitContainerStatuses, p.Status.ContainerStatuses) {
				word := "waits"
				if s.State.Running != nil {
					word = "runs"
				} else if s.State.Terminated != nil {
					word = "ended"
				}
				now += fmt.Sprintf(" %s:%s:%d", s.Name, word, s.RestartCount)
			}
			_, c := podutil.GetPodConditionFromList(p.Status.Conditions, corev1.AllContainersRestarting)
			if slices.Equal(got, want) && now == state && c != nil && c.Status == corev1.ConditionFalse {
				seen += len(got)
				return
			}
		}
		t.Fatalf("%q %q, want %q %q", now, got, state, want)
	}
	step("Pending setup:runs:0 watch:waits:0 main:waits:0 more:waits:0", "vm a")
	if _, c := podutil.GetPodCondition(&get().Status, corev1.PodInitialized); c.Status != corev1.ConditionFalse {
		t.Errorf("initialized while an init container runs: %v", c)
	}
	host.Call("exit", 0, 0)
	step("Running setup:ended:0 watch:runs:0 main:runs:0 more:runs:0", "add 1 b", "start 1", "add 2 c", "add 3 d", "start 2", "start 3")
	host.Call("exit", 2, 1)
	step("Running setup:ended:0 watch:runs:0 main:ended:0 more:runs:0")
	host.Call("exit", 1, 88)
	step("Running setup:runs:1 watch:waits:1 main:waits:1 more:waits:1", "kill 3 9", "start 0")
	last := get().Status.ContainerStatuses[1].LastTerminationState.Terminated
	if last == nil || last.Reason != restartingAll || last.ExitCode != 137 {
		t.Errorf("last state %v", last)
	}
	host.Call("exit", 0, 0)
	step("Running setup:ended:1 watch:runs:1 main:runs:1 more:runs:1", "start 1", "start 2", "start 3")

	_, ready := podutil.GetPodCondition(&get().Status, corev1.PodReady)
	if ready.Status != corev1.ConditionFalse || ready.Reason != "ReadinessGatesNotReady" {
		t.Errorf("ready without the gate: %v", ready)
	}
	p := get()
	p.Status.Conditions = append(p.Status.Conditions, corev1.PodCondition{Type: "example.com/gate", Status: corev1.ConditionTrue})
	if _, err := n.cs.CoreV1().Pods("default").UpdateStatus(ctx, p, metav1.UpdateOptions{}); err != nil {
		t.Fatal(err)
	}
	n.sync(p)
	for range 100 {
		time.Sleep(10 * time.Millisecond)
		p = get()
		if _, ready = podutil.GetPodCondition(&p.Status, corev1.PodReady); ready.Status == corev1.ConditionTrue {
			break
		}
	}
	var order []string
	for _, c := range p.Status.Conditions {
		order = append(order, string(c.Type)+"="+string(c.Status))
	}
	if got := strings.Join(order, " "); got != "example.com/gate=True PodReadyToStartContainers=True Initialized=True Ready=True ContainersReady=True PodScheduled=True AllContainersRestarting=False" {
		t.Error(got)
	}
}
