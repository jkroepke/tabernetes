package main

import (
	"fmt"
	"slices"
	"strings"
	"syscall/js"
	"time"

	corev1 "k8s.io/api/core/v1"
	apiequality "k8s.io/apimachinery/pkg/api/equality"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	resourcehelper "k8s.io/component-helpers/resource"
	"k8s.io/klog/v2"
	podutil "k8s.io/kubernetes/pkg/api/v1/pod"
	kubeevents "k8s.io/kubernetes/pkg/kubelet/events"
	"k8s.io/kubernetes/pkg/kubelet/lifecycle"
	"k8s.io/utils/ptr"
)

// The resources of a pod can change while it runs: kubectl patch pod web
// --subresource resize, or the VerticalPodAutoscaler. The requests are for the
// scheduler, and nothing holds a pod back at its CPU limit in a tab: they
// change at once, and the VM keeps the CPUs that it has. The memory limit is
// the memory of the VM, which changes while it runs, up to what the VM reserved
// when it started. More than that takes a new VM: once each container that runs
// restarts for it (resizePolicy), or after it ended on its own, for example for
// lack of memory. Conditions, events and messages are the ones of the kubelet
// (pkg/kubelet/allocation).

// podResize is the resize of a pod that waits or that is on its way.
type podResize struct {
	pod               *corev1.Pod // it asks for other resources than the pod has
	pending, progress *corev1.PodCondition
}

// vmSize is the memory of the VM: the limit of the pod, or 0 without any.
func vmSize(spec *corev1.PodSpec) int64 {
	return podLimit(spec, corev1.ResourceMemory, (*resource.Quantity).Value)
}

// podCPUs is how many CPUs the VM gets: as many whole ones as the CPU limit of the
// pod has. A pod without a limit has one: its kernel and its programs
// start faster with one (vm/AGENTS.md, "Several CPUs"). The computer may
// have fewer, and the kernel is built for eight.
func podCPUs(spec *corev1.PodSpec) int64 {
	return max(podLimit(spec, corev1.ResourceCPU, (*resource.Quantity).MilliValue)/1000, 1)
}

// podLimit is the limit of the pod for r, or else the limits of the containers
// that run at the same time (the containers and sidecars, or the largest init
// container), as the scheduler counts the requests of a pod. 0 without any
// limit.
func podLimit(spec *corev1.PodSpec, r corev1.ResourceName, value func(*resource.Quantity) int64) int64 {
	if spec.Resources != nil {
		if q, ok := spec.Resources.Limits[r]; ok {
			return value(&q)
		}
	}
	var sum, initMax int64
	for _, c := range spec.InitContainers {
		if q := c.Resources.Limits[r]; podutil.IsRestartableInitContainer(&c) {
			sum += value(&q)
		} else {
			initMax = max(initMax, value(&q))
		}
	}
	for _, c := range spec.Containers {
		q := c.Resources.Limits[r]
		sum += value(&q)
	}
	return max(sum, initMax)
}

const (
	mib = 1 << 20
	// a pod without a limit has this memory, and every VM reserves as much
	// (DEFAULT_MEMORY of podworker.ts, for a VM ahead of its pod, and of
	// vm/api/machine.ts). The kernel takes it only when the pod needs it.
	vmDefaultMemory = 1024 * mib
	// the same on a phone or tablet: Safari on an iPhone 11 lets a page reserve
	// 4 GiB in all, which would be gone with handheldPods pods
	vmHandheldMemory = 512 * mib
	vmMinMemory      = 64 * mib   // less, and the VM does not start
	vmMaxMemory      = 3584 * mib // a wasm memory ends at 4096 MiB
	// of the kernel and of the emulator, which do not count against the
	// limits of a pod on a real node either. A VM ahead of its pod has room for it
	// (SPARE_MEMORY of podworker.ts)
	vmOverhead = 24 * mib
)

// defaultMemory is vmDefaultMemory for a pod of this node.
func (n *tabNode) defaultMemory() int64 {
	if n.handheld() {
		return vmHandheldMemory
	}
	return vmDefaultMemory
}

// vmMemory is the memory that a VM gets, unlimited the one without a limit
// (defaultMemory).
func vmMemory(spec *corev1.PodSpec, unlimited int64) int64 {
	m := vmSize(spec)
	if m == 0 {
		return unlimited
	}
	m = (m+mib-1)/mib*mib + vmOverhead
	if withoutMemoryLimit(spec) {
		m = max(m, unlimited)
	}
	return min(max(m, vmMinMemory), vmMaxMemory)
}

// withoutMemoryLimit tells whether a container of the pod may use all memory
// that is free.
func withoutMemoryLimit(spec *corev1.PodSpec) bool {
	if spec.Resources != nil {
		if _, ok := spec.Resources.Limits[corev1.ResourceMemory]; ok {
			return false
		}
	}
	for c := range podutil.ContainerIter(spec, podutil.InitContainers|podutil.Containers) {
		if _, ok := c.Resources.Limits[corev1.ResourceMemory]; !ok {
			return true
		}
	}
	return false
}

// memoryVolumeSize is the size of an emptyDir in memory: its limit, but not
// more than the pod may use (calculateEmptyDirMemorySize of the kubelet).
func memoryVolumeSize(spec *corev1.PodSpec, limit *resource.Quantity, unlimited int64) int64 {
	size := vmSize(spec)
	if withoutMemoryLimit(spec) {
		size = vmMemory(spec, unlimited)
	}
	if limit != nil && limit.Sign() > 0 {
		size = min(size, limit.Value())
	}
	return size
}

// withResources is spec with the resources of want.
func withResources(spec, want *corev1.PodSpec) *corev1.PodSpec {
	out := spec.DeepCopy()
	out.Resources = want.Resources.DeepCopy()
	for c := range podutil.ContainerIter(out, podutil.InitContainers|podutil.Containers) {
		if w := specOf(want, c.Name); w != nil {
			c.Resources = *w.Resources.DeepCopy()
		}
	}
	return out
}

func specOf(spec *corev1.PodSpec, name string) *corev1.Container {
	for c := range podutil.ContainerIter(spec, podutil.InitContainers|podutil.Containers) {
		if c.Name == name {
			return c
		}
	}
	return nil
}

// restartsFor tells whether c restarts when one of its resources changes from
// old to now.
func restartsFor(c *corev1.Container, old, now corev1.ResourceRequirements) bool {
	return slices.ContainsFunc(c.ResizePolicy, func(p corev1.ContainerResizePolicy) bool {
		r := p.ResourceName
		return p.RestartPolicy == corev1.RestartContainer &&
			(!old.Requests[r].Equal(now.Requests[r]) || !old.Limits[r].Equal(now.Limits[r]))
	})
}

// resize takes over the resources of pod that changed, or tells why they have
// to wait. n.mu is held.
func (n *tabNode) resize(tp *tabPod, pod *corev1.Pod) {
	if _, ok := webllmModel(tp.main().spec.Image); ok {
		return // the model of this pod is not a container
	}
	tp.mu.Lock()
	defer tp.mu.Unlock()
	if tp.down != nil || tp.ended() {
		return
	}
	r := &tp.resizing
	spec := withResources(tp.spec, &pod.Spec)
	if apiequality.Semantic.DeepEqual(spec, tp.spec) {
		if r.pod = nil; r.pending != nil {
			r.pending = nil
			go tp.update()
		}
		return
	}
	r.pod = pod
	cond := &corev1.PodCondition{Status: corev1.ConditionTrue, ObservedGeneration: pod.Generation, LastTransitionTime: metav1.Now()}
	var why string
	if cond.Reason, why, cond.Message = n.refusesResize(tp, spec); cond.Reason != "" {
		cond.Type = corev1.PodResizePending
		old := r.pending
		if old != nil {
			cond.LastTransitionTime = old.LastTransitionTime
		}
		if old == nil || *old != *cond {
			go tp.update()
		}
		if old == nil || old.Reason != cond.Reason || old.ObservedGeneration != cond.ObservedGeneration {
			reason := kubeevents.ResizeDeferred
			if cond.Reason == corev1.PodReasonInfeasible {
				reason = kubeevents.ResizeInfeasible
			}
			tp.event(corev1.EventTypeWarning, reason, kubeevents.PodResizePendingMsg(klog.Background(), pod, why, cond.Message, pod.Generation))
		}
		r.pending = cond
		return
	}
	cond.Type = corev1.PodResizeInProgress
	*r = podResize{progress: cond}
	tp.spec = spec
	tp.pod.Spec = *withResources(&tp.pod.Spec, spec) // for the downward API
	for _, c := range tp.ctrs {
		if s := specOf(spec, c.spec.Name); s != nil && !apiequality.Semantic.DeepEqual(c.spec.Resources, s.Resources) {
			c.spec.Resources, c.backoff = s.Resources, 0
		}
	}
	tp.event(corev1.EventTypeNormal, kubeevents.ResizeStarted, kubeevents.PodResizeStartedMsg(klog.Background(), tp.pod, pod.Generation))
	tp.post(podEvent{kind: "resize", i: -1})
	tp.refreshSoon()
	go tp.update()
}

// retryResizes looks again at the pods that wait for other resources, now that
// a container or a pod ended. n.mu is held.
func (n *tabNode) retryResizes() {
	for _, tp := range n.pods {
		tp.mu.Lock()
		pod := tp.resizing.pod
		tp.mu.Unlock()
		if pod != nil {
			n.resize(tp, pod)
		}
	}
}

// ended tells whether the pod is over. tp.mu is held.
func (tp *tabPod) ended() bool {
	return tp.phase == corev1.PodSucceeded || tp.phase == corev1.PodFailed
}

// refusesResize is why tp cannot have the resources of spec now, or "": the
// reason of the condition, the one of the kubelet's admission, and a message.
// n.mu and tp.mu are held.
func (n *tabNode) refusesResize(tp *tabPod, spec *corev1.PodSpec) (reason, why, msg string) {
	requests := func(spec *corev1.PodSpec) corev1.ResourceList {
		return resourcehelper.PodRequests(&corev1.Pod{Spec: *spec}, resourcehelper.PodResourcesOptions{})
	}
	used := corev1.ResourceList{}
	for _, o := range n.pods {
		if o == tp {
			continue
		}
		o.mu.Lock()
		if !o.ended() {
			for r, q := range requests(o.spec) {
				q.Add(used[r])
				used[r] = q
			}
		}
		o.mu.Unlock()
	}
	asked, capacity := requests(spec), n.capacity()
	for _, e := range []struct {
		lifecycle.InsufficientResourceError
		why string
	}{
		{lifecycle.InsufficientResourceError{
			ResourceName: corev1.ResourceCPU, Requested: asked.Cpu().MilliValue(), Used: used.Cpu().MilliValue(), Capacity: capacity.Cpu().MilliValue(),
		}, lifecycle.OutOfCPU},
		{lifecycle.InsufficientResourceError{
			ResourceName: corev1.ResourceMemory, Requested: asked.Memory().Value(), Used: used.Memory().Value(), Capacity: capacity.Memory().Value(),
		}, lifecycle.OutOfMemory},
	} {
		if e.GetInsufficientAmount() > 0 {
			return corev1.PodReasonDeferred, e.why, e.Error()
		}
	}
	if tp.vmReserve == 0 || vmMemory(spec, tp.n.defaultMemory()) <= tp.vmReserve {
		return "", "", ""
	}
	most := resource.NewQuantity(tp.vmReserve, resource.BinarySI)
	lost := emptyHostPaths(tp.pod)
	for _, v := range spec.Volumes {
		if v.EmptyDir != nil {
			lost = append(lost, v.Name)
		}
	}
	if len(lost) > 0 {
		return corev1.PodReasonInfeasible, corev1.PodReasonInfeasible, fmt.Sprintf("the VM of the pod cannot have more than %s of memory, and a new VM would lose the files of the volume %s", most, strings.Join(lost, ", "))
	}
	ofPod := !apiequality.Semantic.DeepEqual(tp.spec.Resources, spec.Resources)
	for _, c := range tp.ctrs {
		if c.kind == ctrEphemeral || !c.up {
			continue
		}
		restart := restartsFor(&c.spec, c.spec.Resources, specOf(spec, c.spec.Name).Resources) ||
			ofPod && restartsFor(&c.spec, corev1.ResourceRequirements{}, ptr.Deref(spec.Resources, corev1.ResourceRequirements{}))
		if !restart || c.kind == ctrInit && !c.sidecar {
			return corev1.PodReasonDeferred, corev1.PodReasonDeferred, fmt.Sprintf("the VM of the pod cannot have more than %s of memory: a new one starts once container %s restarts", most, c.spec.Name)
		}
	}
	return "", "", ""
}

// needsVM tells whether the memory limit of the pod takes a new VM. tp.mu is
// held.
func (tp *tabPod) needsVM() bool { return vmMemory(tp.spec, tp.n.defaultMemory()) > tp.vmReserve }

// idle tells whether no container runs or starts, so that a new VM can take
// over: one whose image still comes just starts there. tp.mu is held.
func (tp *tabPod) idle() bool {
	return !slices.ContainsFunc(tp.ctrs, func(c *tabCtr) bool {
		return c.kind != ctrEphemeral && (c.up || c.pending && (c.pull == nil || c.pull.wasPulled()))
	})
}

// actuate gives the containers of v that run the resources of the pod: they go
// on with them, or end and start again. It returns true if the pod goes on in
// a new VM.
func (tp *tabPod) actuate(v *vmPod) bool {
	tp.mu.Lock()
	vm, memory := tp.needsVM(), vmMemory(tp.spec, tp.n.defaultMemory())
	if !vm && memory != tp.vmMemory {
		tp.mu.Unlock()
		if v.h.Type() == js.TypeObject {
			v.h.Call("setMemory", memory) // memorySet goes on with the rest
		}
		return false
	}
	var again []*tabCtr
	for _, c := range tp.ctrs {
		switch {
		case c.kind == ctrEphemeral || !c.up:
		case !vm && !restartsFor(&c.spec, c.actual, c.spec.Resources):
			c.actual = c.spec.Resources
		case !c.renew:
			c.renew = true
			again = append(again, c)
		}
	}
	idle := tp.idle()
	tp.mu.Unlock()
	if !vm && v.h.Type() == js.TypeObject {
		tp.showLimits(v)
	}
	for _, c := range again {
		go tp.renewCtr(v, c, fmt.Sprintf("Container %s resize requires restart", c.spec.Name))
	}
	if vm && idle {
		return true
	}
	tp.resized()
	return false
}

// memorySet tells that the memory of v is now n, or with msg that the pod uses
// more. It returns true if the pod goes on in a new VM.
func (tp *tabPod) memorySet(v *vmPod, n int64, msg string) bool {
	tp.mu.Lock()
	if msg == "" {
		tp.vmMemory = n
		tp.mu.Unlock()
		return tp.actuate(v)
	}
	r := tp.resizing.progress
	if r == nil || n != vmMemory(tp.spec, tp.n.defaultMemory()) {
		tp.mu.Unlock()
		return false
	}
	msg = fmt.Sprintf("cannot decrease memory limits: attempting to set pod memory limit (%d) below current usage", vmSize(tp.spec))
	if r.Message != msg {
		r.Reason, r.Message = corev1.PodReasonError, msg
		tp.event(corev1.EventTypeWarning, kubeevents.ResizeError, kubeevents.PodResizeErrorMsg(klog.Background(), tp.pod, r.ObservedGeneration, msg))
		go tp.update()
	}
	tp.mu.Unlock()
	time.AfterFunc(10*time.Second, func() { tp.post(podEvent{kind: "resize", i: -1, gen: v.gen}) })
	return false
}

// resized ends a resize once every container that runs has its resources.
func (tp *tabPod) resized() {
	tp.mu.Lock()
	r := &tp.resizing
	done := r.progress != nil && tp.vmMemory == vmMemory(tp.spec, tp.n.defaultMemory()) && !slices.ContainsFunc(tp.ctrs, func(c *tabCtr) bool {
		return c.kind != ctrEphemeral && (c.renew || c.pending || c.up && !apiequality.Semantic.DeepEqual(c.actual, c.spec.Resources))
	})
	var msg string
	if done {
		msg = kubeevents.PodResizeCompletedMsg(klog.Background(), tp.pod, r.progress.ObservedGeneration)
		r.progress = nil
	}
	tp.mu.Unlock()
	if done {
		tp.event(corev1.EventTypeNormal, kubeevents.ResizeCompleted, msg)
		tp.update()
	}
}

// setResources sets what the status of the pod says of its resources: the
// ones of the pod, and at a container that runs the ones that it has. tp.mu
// is held.
func (tp *tabPod) setResources(s *corev1.PodStatus) {
	s.AllocatedResources = resourcehelper.PodRequests(&corev1.Pod{Spec: *tp.spec}, resourcehelper.PodResourcesOptions{})
	if s.Resources != nil && tp.resizing.progress != nil {
		return
	}
	s.Resources = &corev1.ResourceRequirements{
		Requests: s.AllocatedResources.DeepCopy(),
		Limits:   resourcehelper.PodLimits(&corev1.Pod{Spec: *tp.spec}, resourcehelper.PodResourcesOptions{}),
	}
}

func (c *tabCtr) setResources(cs *corev1.ContainerStatus) {
	r := c.spec.Resources
	if cs.State.Running != nil {
		r = c.actual
	}
	cs.Resources = r.DeepCopy()
	cs.AllocatedResources = c.spec.Resources.DeepCopy().Requests
}

// mountStatuses is what the status of a container says of its volumes.
func mountStatuses(mounts []corev1.VolumeMount) []corev1.VolumeMountStatus {
	var out []corev1.VolumeMountStatus
	for _, m := range mounts {
		s := corev1.VolumeMountStatus{Name: m.Name, MountPath: m.MountPath, ReadOnly: m.ReadOnly}
		if m.ReadOnly {
			disabled := corev1.RecursiveReadOnlyDisabled
			s.RecursiveReadOnly = &disabled
		}
		out = append(out, s)
	}
	return out
}
