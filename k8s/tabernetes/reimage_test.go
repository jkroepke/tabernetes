package main

import (
	"context"
	"errors"
	"fmt"
	"net"
	"slices"
	"strings"
	"syscall/js"
	"testing"
	"time"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/apimachinery/pkg/util/validation/field"
	"k8s.io/client-go/kubernetes/fake"
	k8stesting "k8s.io/client-go/testing"
	"k8s.io/kubernetes/pkg/apis/core"
	corev1conv "k8s.io/kubernetes/pkg/apis/core/v1"
	"k8s.io/kubernetes/pkg/apis/core/validation"
	"k8s.io/utils/ptr"
)

// fakeVMs is the host of a session whose VMs run nothing: they tell what
// a VM would, and lines has what they were told. An image called "missing"
// does not come, one called "slow" never does, and "unmounted" stands for a pod
// whose persistent volume pv-1 does not open. early has the images that
// a VM may pull before their containers come, envs the environment of each
// container. used is what the programs use of the memory.
const fakeVMs = `
const lines = [], envs = {};
const host = { lines, envs, vm: { unsupported: "", start(o, cb) {
  let gone = false;
  host.exit = (i, code, oom = false) => cb.exit(i, code, "", "", oom);
  const later = (f) => setTimeout(() => { if (!gone) f(); });
  const pull = (c) => {
    if (c.image === "slow") return false;
    if (c.image === "missing") { cb.error("not found", true, false, c.index, ""); return false; }
    if (c.image === "unmounted") { cb.error("no files", false, false, -1, "pv-1"); return false; }
    cb.pulled(c.index, { imageID: c.image + "@sha256:1", size: 1, stopSignal: "", user: "" });
    return true;
  };
  const volumes = o.imageVolumes || [];
  lines.push(["vm", ...[...o.containers, ...volumes].map((c) => c.image)].join(" "));
  host.memory = o.memory;
  host.early = (o.early || []).map((c) => c.image).join(" ");
  let config;
  const configured = new Promise((r) => { config = r; });
  if (o.config) config(o.config);
  later(async () => {
    if (!volumes.map(pull).every(Boolean)) return;
    const there = o.containers.filter(pull), cfg = await configured;
    if (!o.several && !there.length) return;
    for (const c of there) if (!(cfg.skip || []).includes(c.name)) {
      envs[c.name] = cfg.containers[c.name].env.join(" ");
      if (o.start.includes(c.index)) later(() => cb.started(c.index, { identity: { uid: 1000, gid: 0, groups: [0, 10] } }));
    }
  });
  return {
    config,
    command(line) {
      lines.push(line);
      const [word, i, signal] = line.split(" ");
      later(() => word === "start" ? cb.started(+i, {}) : cb.exit(+i, 128 + +signal, "", "", false));
    },
    setMemory(bytes) {
      lines.push("memory " + bytes / 2 ** 20);
      const busy = bytes < host.used;
      if (!busy) host.memory = bytes;
      later(() => cb.memory(bytes, busy ? "busy" : ""));
    },
    add(c) { lines.push("add " + c.index + " " + c.image); envs[c.name] = c.env.join(" "); later(() => pull(c)); },
    update() {}, // the limits in /sys/fs/cgroup
    stop() { gone = true; lines.push("stop"); },
  };
} } };
return host;`

// fakeNode is a tab node with fakeVMs that runs pod. Its API server refuses
// the status changes that a real one refuses.
func fakeNode(t *testing.T, pod *corev1.Pod) (*tabNode, js.Value) {
	host := js.Global().Get("Function").New(fakeVMs).Invoke()
	_, cidr, _ := net.ParseCIDR("10.244.1.0/24")
	cs := fake.NewClientset(pod)
	cs.PrependReactor("update", "pods", func(a k8stesting.Action) (bool, runtime.Object, error) {
		pod := a.(k8stesting.UpdateAction).GetObject().(*corev1.Pod)
		obj, err := cs.Tracker().Get(a.GetResource(), pod.Namespace, pod.Name)
		if err != nil {
			return true, nil, err
		}
		var now, old core.Pod
		if err := errors.Join(corev1conv.Convert_v1_Pod_To_core_Pod(pod, &now, nil), corev1conv.Convert_v1_Pod_To_core_Pod(obj.(*corev1.Pod), &old, nil)); err != nil {
			return true, nil, err
		}
		opts := validation.PodValidationOptions{AllowContainerRestartPolicyRules: true, AllowRestartAllContainers: true}
		errs := validation.ValidateContainerStateTransition(now.Status.ContainerStatuses, old.Status.ContainerStatuses, field.NewPath("status", "containerStatuses"), now.Spec, opts)
		errs = append(errs, validation.ValidateInitContainerStateTransition(now.Status.InitContainerStatuses, old.Status.InitContainerStatuses, field.NewPath("status", "initContainerStatuses"), now.Spec, opts)...)
		if err := errs.ToAggregate(); err != nil {
			t.Errorf("status refused: %v", err)
			return true, nil, err
		}
		return false, nil, nil
	})
	return &tabNode{name: "tab-1", ip: "100.80.1.1", podCIDR: cidr, host: host, cs: cs, events: make(chan tabEvent, 100), pods: map[types.UID]*tabPod{}}, host
}

func TestImageOfAPodChanges(t *testing.T) {
	type step struct {
		image, state string
		side         bool
		want         []string
	}
	// a pod waits for its only image, and needs another VM when it does not come
	t.Run("alone", func(t *testing.T) {
		n, change := imagePod(t, false)
		for _, s := range []step{
			{"", "InvalidImageName", false, nil},
			{"missing", "ErrImagePull", false, []string{"vm missing", "stop"}},
			{"slow", "ErrImagePull", false, []string{"vm slow"}},
			{"web:1", "web:1 web:1@sha256:1 restarts=0", false, []string{"stop", "vm web:1"}},
			{"web:2", "web:2 web:2@sha256:1 restarts=1", false, []string{"kill 0 15", "add 1 web:2", "start 1"}},
		} {
			change(s.image, s.side, s.state, s.want)
		}
		imageEvents(t, n, 2, "Failed Error: InvalidImageName", "Killing Container web definition changed, will be restarted")
		// it was ready all the time that it took to start again
		ready := false
		for _, a := range n.cs.(*fake.Clientset).Actions() {
			u, ok := a.(k8stesting.UpdateAction)
			if !ok {
				continue
			}
			for _, c := range u.GetObject().(*corev1.Pod).Status.ContainerStatuses {
				if ready && !c.Ready {
					t.Errorf("not ready: %+v", c.State)
				}
				ready = ready || c.Ready
			}
		}
		if !ready {
			t.Error("the pod was never ready")
		}
	})
	// the other containers of a pod go on
	t.Run("beside another", func(t *testing.T) {
		n, change := imagePod(t, true)
		for _, s := range []step{
			{"", "InvalidImageName", true, []string{"vm side"}},
			{"missing", "ErrImagePull", true, []string{"add 1 missing"}},
			{"slow", "ErrImagePull", true, []string{"add 2 slow"}},
			{"web:1", "web:1 web:1@sha256:1 restarts=0", true, []string{"add 3 web:1", "start 3"}},
			{"web:2", "web:2 web:2@sha256:1 restarts=1", true, []string{"kill 3 15", "add 4 web:2", "start 4"}},
			{"missing", "ErrImagePull", true, []string{"kill 4 15", "add 5 missing"}},
			{"Web", "InvalidImageName", true, nil},
			{"slow", "InvalidImageName", true, []string{"add 6 slow"}},
			{"web:3", "web:3 web:3@sha256:1 restarts=2", true, []string{"add 7 web:3", "start 7"}},
		} {
			change(s.image, s.side, s.state, s.want)
		}
		imageEvents(t, n, 3,
			"InspectFailed Failed to apply default image tag \"Nginx\": couldn't parse image name \"Nginx\": invalid reference format: repository name (library/Nginx) must be lowercase",
			"Failed Error: InvalidImageName",
			"Killing Container web definition changed, will be restarted",
			"Pulled Container image \"web:3\" already present on machine and can be accessed by the pod",
		)
	})
}

// imagePod runs a pod with the container web, whose image has no valid name,
// and the container side if there is one. change gives web another image, and
// waits for its state, for side to run, and for what the VMs were told.
func imagePod(t *testing.T, side bool) (n *tabNode, change func(image string, side bool, state string, want []string)) {
	ctx := context.Background()
	pod := &corev1.Pod{ObjectMeta: metav1.ObjectMeta{Name: "web", Namespace: "default", UID: "1"}}
	pod.Spec = corev1.PodSpec{
		RestartPolicy:                 corev1.RestartPolicyNever,
		EnableServiceLinks:            ptr.To(false),
		TerminationGracePeriodSeconds: ptr.To(int64(1)),
		Containers:                    []corev1.Container{{Name: "web", Image: "Nginx"}},
	}
	if side {
		pod.Spec.Containers = append(pod.Spec.Containers, corev1.Container{Name: "side", Image: "side"})
	}
	n, host := fakeNode(t, pod)
	n.sync(pod)
	tp := n.pods["1"]
	t.Cleanup(func() { tp.stop("", "") })

	seen := 0
	return n, func(image string, side bool, state string, want []string) {
		t.Helper()
		if image != "" {
			pod = pod.DeepCopy()
			pod.Generation++
			pod.Spec.Containers[0].Image = image
			n.sync(pod)
		}
		var got []string
		var now string
		for range 200 {
			time.Sleep(10 * time.Millisecond)
			got = nil
			for i := seen; i < host.Get("lines").Length(); i++ {
				got = append(got, host.Get("lines").Index(i).String())
			}
			p, err := n.cs.CoreV1().Pods("default").Get(ctx, "web", metav1.GetOptions{})
			if err != nil {
				t.Fatal(err)
			}
			now = ""
			runs := false
			for i, s := range p.Status.ContainerStatuses {
				switch {
				case i == 1:
					runs = s.State.Running != nil
				case s.State.Waiting != nil:
					now += s.State.Waiting.Reason
				case s.State.Running != nil:
					now += fmt.Sprintf("%s %s restarts=%d", s.Image, s.ImageID, s.RestartCount)
				}
			}
			if slices.Equal(got, want) && now == state && runs == side && p.Status.ObservedGeneration == pod.Generation {
				seen += len(got)
				return
			}
		}
		t.Fatalf("%s: %q %q, want %q %q", image, now, got, state, want)
	}
}

// imageEvents checks that n has told the events want of the container web, and
// that it was created so many times.
func imageEvents(t *testing.T, n *tabNode, created int, want ...string) {
	t.Helper()
	var events []string
	for len(n.events) > 0 {
		if e := <-n.events; e.ref.FieldPath == "spec.containers{web}" {
			events = append(events, e.reason+" "+e.message)
		}
	}
	for _, want := range want {
		if !slices.Contains(events, want) {
			t.Errorf("no event %q in\n%s", want, strings.Join(events, "\n"))
		}
	}
	if got := len(slices.DeleteFunc(slices.Clone(events), func(s string) bool { return !strings.HasPrefix(s, "Created ") })); got != created {
		t.Errorf("created %d times:\n%s", got, strings.Join(events, "\n"))
	}
}

// The node of a saved cluster has the runtime of an earlier release.
func TestRuntimeOfASavedNode(t *testing.T) {
	js.Global().Set("tabernetesVersion", "v2.3.0")
	defer js.Global().Delete("tabernetesVersion")
	n, _ := fakeNode(t, &corev1.Pod{})
	old := n.node()
	old.Spec.PodCIDR = "10.244.1.0/24"
	old.Status.NodeInfo.MachineID, old.Status.NodeInfo.ContainerRuntimeVersion = "saved", "wasmkernel://7.3.11-jkroepke"
	if _, err := n.cs.CoreV1().Nodes().Create(t.Context(), old, metav1.CreateOptions{}); err != nil {
		t.Fatal(err)
	}
	if err := n.register(t.Context()); err != nil {
		t.Fatal(err)
	}
	got, err := n.cs.CoreV1().Nodes().Get(t.Context(), n.name, metav1.GetOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if i := got.Status.NodeInfo; i.MachineID != "saved" || i.ContainerRuntimeVersion != "ctab://2.3.0" {
		t.Errorf("machine %q, runtime %q", i.MachineID, i.ContainerRuntimeVersion)
	}
}
