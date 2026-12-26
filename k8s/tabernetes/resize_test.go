package main

import (
	"context"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/utils/ptr"
)

func limits(cpu, memory string) corev1.ResourceRequirements {
	l := corev1.ResourceList{corev1.ResourceCPU: resource.MustParse(cpu), corev1.ResourceMemory: resource.MustParse(memory)}
	return corev1.ResourceRequirements{Limits: l, Requests: l}
}

func TestVMMemory(t *testing.T) {
	always := ptr.To(corev1.ContainerRestartPolicyAlways)
	for _, c := range []struct {
		spec corev1.PodSpec
		want int64
	}{
		{corev1.PodSpec{Containers: []corev1.Container{{}}}, 256},
		{corev1.PodSpec{Containers: []corev1.Container{{Resources: limits("1", "10Mi")}}}, 128},
		{corev1.PodSpec{Containers: []corev1.Container{{Resources: limits("1", "300M")}, {Resources: limits("1", "100Mi")}}}, 387},
		{corev1.PodSpec{Containers: []corev1.Container{{Resources: limits("1", "64Gi")}}}, 2048},
		{corev1.PodSpec{
			InitContainers: []corev1.Container{{Resources: limits("1", "700Mi")}, {Resources: limits("1", "100Mi"), RestartPolicy: always}},
			Containers:     []corev1.Container{{Resources: limits("1", "200Mi")}},
		}, 700},
		{corev1.PodSpec{Resources: ptr.To(limits("1", "500Mi")), Containers: []corev1.Container{{Resources: limits("1", "200Mi")}}}, 500},
	} {
		if got := vmMemory(&c.spec) >> 20; got != c.want {
			t.Errorf("%d MiB, want %d for %v", got, c.want, c.spec)
		}
	}
}

func TestResizeOfAPod(t *testing.T) {
	pod := &corev1.Pod{ObjectMeta: metav1.ObjectMeta{Name: "web", Namespace: "default", UID: "1", Generation: 1}}
	pod.Spec = corev1.PodSpec{
		RestartPolicy:                 corev1.RestartPolicyOnFailure,
		EnableServiceLinks:            ptr.To(false),
		TerminationGracePeriodSeconds: ptr.To(int64(1)),
		InitContainers:                []corev1.Container{{Name: "init", Image: "init"}},
		Containers: []corev1.Container{
			{Name: "web", Image: "web", Resources: limits("100m", "200Mi"), ResizePolicy: []corev1.ContainerResizePolicy{
				{ResourceName: corev1.ResourceCPU, RestartPolicy: corev1.NotRequired},
				{ResourceName: corev1.ResourceMemory, RestartPolicy: corev1.RestartContainer},
			}},
			{Name: "job", Image: "job"},
		},
	}
	n, host := fakeNode(t, pod)
	n.sync(pod)
	tp := n.pods["1"]
	defer tp.stop("", "")

	seen := 0
	// step waits for the lines of the VM and for the state of the pod: its
	// conditions of a resize, and per container what it is, has and may have.
	step := func(name, state string, want ...string) {
		t.Helper()
		var got []string
		var now string
		for range 300 {
			time.Sleep(10 * time.Millisecond)
			got = nil
			for i := seen; i < host.Get("lines").Length(); i++ {
				got = append(got, host.Get("lines").Index(i).String())
			}
			p, err := n.cs.CoreV1().Pods("default").Get(context.Background(), "web", metav1.GetOptions{})
			if err != nil {
				t.Fatal(err)
			}
			now = ""
			for _, c := range p.Status.Conditions {
				if c.Type == corev1.PodResizePending || c.Type == corev1.PodResizeInProgress {
					now += fmt.Sprintf("%s %s: ", c.Type, c.Reason)
				}
			}
			for _, s := range p.Status.ContainerStatuses {
				switch {
				case s.State.Terminated != nil:
					now += fmt.Sprintf("%s exit=%d ", s.Name, s.State.Terminated.ExitCode)
				case s.State.Running != nil && s.Resources != nil:
					now += fmt.Sprintf("%s %s %s of %s restarts=%d ", s.Name, s.Resources.Limits.Cpu(), s.Resources.Limits.Memory(), s.AllocatedResources.Memory(), s.RestartCount)
				}
			}
			now = strings.TrimSpace(now)
			if slices.Equal(got, want) && now == state && p.Status.ObservedGeneration == pod.Generation {
				seen += len(got)
				return
			}
		}
		t.Fatalf("%s: %q %q, want %q %q", name, now, got, state, want)
	}
	resize := func(r corev1.ResourceRequirements) {
		pod = pod.DeepCopy()
		pod.Generation++
		pod.Spec.Containers[0].Resources = r
		n.sync(pod)
	}
	for range 100 {
		if time.Sleep(10 * time.Millisecond); host.Get("lines").Length() == 1 && host.Get("exit").Truthy() {
			break
		}
	}
	time.Sleep(100 * time.Millisecond)
	host.Call("exit", 0, 0)
	step("start", "web 100m 200Mi of 200Mi restarts=0 job 0 0 of 0 restarts=0", "vm init web job", "start 1", "start 2")
	resize(limits("200m", "200Mi"))
	step("more CPU", "web 200m 200Mi of 200Mi restarts=0 job 0 0 of 0 restarts=0")
	resize(limits("1000", "200Mi"))
	step("too much CPU", "PodResizePending Deferred: web 200m 200Mi of 200Mi restarts=0 job 0 0 of 0 restarts=0")
	resize(limits("300m", "300Mi"))
	step("memory, but the job runs", "PodResizePending Deferred: web 200m 200Mi of 200Mi restarts=0 job 0 0 of 0 restarts=0")
	if got := host.Get("memory").Int() >> 20; got != 200 {
		t.Errorf("the VM has %d MiB", got)
	}
	host.Call("exit", 2, 0)
	time.Sleep(200 * time.Millisecond)
	host.Call("exit", 0, 0) // the init container of the new VM
	step("the job ended", "web 300m 300Mi of 300Mi restarts=1 job exit=0", "kill 1 15", "stop", "vm init web job", "start 1")
	if got := host.Get("memory").Int() >> 20; got != 300 {
		t.Errorf("the VM has %d MiB", got)
	}
	resize(limits("300m", "300Mi"))
	step("nothing", "web 300m 300Mi of 300Mi restarts=1 job exit=0")

	var events []string
	for len(n.events) > 0 {
		e := <-n.events
		events = append(events, e.reason+" "+e.message)
	}
	for _, want := range []string{
		"ResizeStarted Pod resize started: {",
		"ResizeCompleted Pod resize completed: {",
		"ResizeDeferred Pod resize OutOfcpu: {",
		"ResizeDeferred Pod resize Deferred: {",
		"Killing Container web resize requires restart",
	} {
		if !slices.ContainsFunc(events, func(e string) bool { return strings.HasPrefix(e, want) }) {
			t.Errorf("no event %q in\n%s", want, strings.Join(events, "\n"))
		}
	}
}
