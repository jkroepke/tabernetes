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
		{corev1.PodSpec{Containers: []corev1.Container{{}}}, 1024},
		{corev1.PodSpec{Containers: []corev1.Container{{Resources: limits("1", "10Mi")}}}, 64},
		{corev1.PodSpec{Containers: []corev1.Container{{Resources: limits("1", "300M")}, {Resources: limits("1", "100Mi")}}}, 411},
		{corev1.PodSpec{Containers: []corev1.Container{{Resources: limits("1", "300Mi")}, {}}}, 1024},
		{corev1.PodSpec{Containers: []corev1.Container{{Resources: limits("1", "2Gi")}, {}}}, 2072},
		{corev1.PodSpec{Containers: []corev1.Container{{Resources: limits("1", "64Gi")}}}, 3584},
		{corev1.PodSpec{
			InitContainers: []corev1.Container{{Resources: limits("1", "700Mi")}, {Resources: limits("1", "100Mi"), RestartPolicy: always}},
			Containers:     []corev1.Container{{Resources: limits("1", "200Mi")}},
		}, 724},
		{corev1.PodSpec{Resources: ptr.To(limits("1", "500Mi")), Containers: []corev1.Container{{Resources: limits("1", "200Mi")}, {}}}, 524},
	} {
		if got := vmMemory(&c.spec, vmDefaultMemory) >> 20; got != c.want {
			t.Errorf("%d MiB, want %d for %v", got, c.want, c.spec)
		}
	}
	// on a phone
	for want, r := range map[int64]corev1.ResourceRequirements{512: {}, 124: limits("1", "100Mi"), 1048: limits("1", "1Gi")} {
		if got := vmMemory(&corev1.PodSpec{Containers: []corev1.Container{{Resources: r}}}, vmHandheldMemory) >> 20; got != want {
			t.Errorf("%d MiB on a phone, want %d", got, want)
		}
	}
}

func TestPodCPUs(t *testing.T) {
	ctrs := func(cpus ...string) (out []corev1.Container) {
		for _, cpu := range cpus {
			out = append(out, corev1.Container{Resources: limits(cpu, "1Gi")})
		}
		return out
	}
	sidecar := ctrs("2")
	sidecar[0].RestartPolicy = ptr.To(corev1.ContainerRestartPolicyAlways)
	for _, c := range []struct {
		spec corev1.PodSpec
		want int64
	}{
		{corev1.PodSpec{Containers: []corev1.Container{{}}}, 1},
		{corev1.PodSpec{Containers: ctrs("500m")}, 1},
		{corev1.PodSpec{Containers: ctrs("1500m")}, 1},
		{corev1.PodSpec{Containers: ctrs("2")}, 2},
		{corev1.PodSpec{Containers: ctrs("1", "1500m")}, 2},
		{corev1.PodSpec{Containers: append(ctrs("4"), corev1.Container{})}, 4},
		{corev1.PodSpec{InitContainers: ctrs("3"), Containers: ctrs("1")}, 3},
		{corev1.PodSpec{InitContainers: sidecar, Containers: ctrs("1")}, 3},
		{corev1.PodSpec{Resources: ptr.To(limits("4", "1Gi")), Containers: ctrs("1")}, 4},
	} {
		if got := podCPUs(&c.spec); got != c.want {
			t.Errorf("%d CPUs, want %d for %v", got, c.want, c.spec)
		}
	}
}

func TestMemoryVolumeSize(t *testing.T) {
	all := &corev1.PodSpec{Containers: []corev1.Container{{Resources: limits("1", "200Mi")}, {Resources: limits("1", "100Mi")}}}
	one := &corev1.PodSpec{Containers: []corev1.Container{{Resources: limits("1", "200Mi")}, {}}}
	for _, c := range []struct {
		spec  *corev1.PodSpec
		limit string
		want  int64
	}{{all, "", 300}, {all, "0", 300}, {all, "50Mi", 50}, {all, "1Gi", 300}, {one, "", 1024}, {one, "500Mi", 500}} {
		var limit *resource.Quantity
		if c.limit != "" {
			limit = ptr.To(resource.MustParse(c.limit))
		}
		if got := memoryVolumeSize(c.spec, limit, vmDefaultMemory) >> 20; got != c.want {
			t.Errorf("%d MiB with the limit %q, want %d", got, c.limit, c.want)
		}
	}
}

func TestResizeOfAPod(t *testing.T) {
	pod := &corev1.Pod{ObjectMeta: metav1.ObjectMeta{Name: "web", Namespace: "default", UID: "1", Generation: 1}}
	pod.Spec = corev1.PodSpec{
		RestartPolicy:                 corev1.RestartPolicyOnFailure,
		EnableServiceLinks:            ptr.To(false),
		TerminationGracePeriodSeconds: ptr.To(int64(1)),
		InitContainers:                []corev1.Container{{Name: "init", Image: "init", Resources: limits("100m", "100Mi")}},
		Containers: []corev1.Container{
			{Name: "web", Image: "web", Resources: limits("100m", "200Mi"), ResizePolicy: []corev1.ContainerResizePolicy{
				{ResourceName: corev1.ResourceCPU, RestartPolicy: corev1.NotRequired},
				{ResourceName: corev1.ResourceMemory, RestartPolicy: corev1.RestartContainer},
			}},
			{Name: "job", Image: "job", Resources: limits("100m", "100Mi")},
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
	const job = " job 100m 100Mi of 100Mi restarts=0"
	memory := func(want int) {
		t.Helper()
		if got := host.Get("memory").Int() >> 20; got != want {
			t.Errorf("the VM has %d MiB, want %d", got, want)
		}
	}
	step("start", "web 100m 200Mi of 200Mi restarts=0"+job, "vm init", "add 1 web", "add 2 job", "start 1", "start 2")
	memory(324)
	resize(limits("200m", "200Mi"))
	step("more CPU", "web 200m 200Mi of 200Mi restarts=0"+job)
	resize(limits("1000", "200Mi"))
	step("too much CPU", "PodResizePending Deferred: web 200m 200Mi of 200Mi restarts=0"+job)
	resize(limits("200m", "300Mi"))
	step("more memory", "web 200m 300Mi of 300Mi restarts=1"+job, "memory 424", "kill 1 15", "start 1")
	memory(424)
	host.Set("used", 250<<20)
	resize(limits("200m", "50Mi"))
	step("less memory than it uses", "PodResizeInProgress Error: web 200m 300Mi of 50Mi restarts=1"+job, "memory 174")
	host.Set("used", 0)
	resize(limits("200m", "60Mi"))
	step("less memory", "web 200m 60Mi of 60Mi restarts=2"+job, "memory 184", "kill 1 15", "start 1")
	resize(limits("300m", "1500Mi"))
	step("more than the VM can have, but the job runs", "PodResizePending Deferred: web 200m 60Mi of 60Mi restarts=2"+job)
	memory(184)
	host.Call("exit", 2, 0)
	time.Sleep(200 * time.Millisecond)
	host.Call("exit", 0, 0) // the init container of the new VM
	step("the job ended", "web 300m 1500Mi of 1500Mi restarts=3 job exit=0", "kill 1 15", "stop", "vm init", "add 1 web", "start 1")
	memory(1624)
	resize(limits("300m", "1500Mi"))
	step("nothing", "web 300m 1500Mi of 1500Mi restarts=3 job exit=0")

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
		"ResizeError Pod resize error: {",
		"Killing Container web resize requires restart",
	} {
		if !slices.ContainsFunc(events, func(e string) bool { return strings.HasPrefix(e, want) }) {
			t.Errorf("no event %q in\n%s", want, strings.Join(events, "\n"))
		}
	}
}

func TestOutOfMemory(t *testing.T) {
	pod := &corev1.Pod{ObjectMeta: metav1.ObjectMeta{Name: "web", Namespace: "default", UID: "1"}}
	pod.Spec = corev1.PodSpec{RestartPolicy: corev1.RestartPolicyNever, EnableServiceLinks: ptr.To(false), Containers: []corev1.Container{{Name: "web", Image: "web"}}}
	n, host := fakeNode(t, pod)
	n.sync(pod)
	defer n.pods["1"].stop("", "")
	for range 300 {
		time.Sleep(10 * time.Millisecond)
		p, err := n.cs.CoreV1().Pods("default").Get(context.Background(), "web", metav1.GetOptions{})
		if err != nil {
			t.Fatal(err)
		}
		if len(p.Status.ContainerStatuses) == 0 {
			continue
		}
		s := p.Status.ContainerStatuses[0].State
		if s.Running != nil {
			host.Call("exit", 0, 137, true)
		}
		if end := s.Terminated; end != nil {
			if end.Reason != "OOMKilled" || end.ExitCode != 137 {
				t.Errorf("%+v", end)
			}
			return
		}
	}
	t.Fatal("the container did not end")
}
