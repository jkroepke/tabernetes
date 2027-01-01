package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"strconv"
	"strings"
	"sync"
	"syscall/js"
	"time"

	coordinationv1 "k8s.io/api/coordination/v1"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"
	apiwatch "k8s.io/apimachinery/pkg/watch"
	"k8s.io/client-go/informers"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/kubernetes/scheme"
	typedcorev1 "k8s.io/client-go/kubernetes/typed/core/v1"
	"k8s.io/client-go/tools/cache"
	"k8s.io/client-go/tools/clientcmd"
	"k8s.io/client-go/tools/record"
	watchtools "k8s.io/client-go/tools/watch"
	"k8s.io/client-go/util/retry"
	"k8s.io/component-base/version"
	"k8s.io/kubernetes/pkg/features"
	"k8s.io/kubernetes/pkg/kubelet/podcertificate"
	podstatus "k8s.io/kubernetes/pkg/kubelet/status"
	"k8s.io/utils/ptr"
)

// The tab node: the browser tab joins the cluster as the node "tab-1", or
// tab-<n> next to other tabs (session.go). Its kubelet (this file,
// tabkubelet.go) runs in the same Go as the control plane, in the shared
// worker or in the tab. It runs huggingface.co/mlc-ai/<model> as a language
// model on the GPU with WebGPU (webllm.go; the tab provides host.gpu,
// web/src/gpu.ts), and every other image as a container: its linux/arm64
// variant runs on a Linux kernel in WebAssembly (vm.go; the tab provides
// host.vm, ctab/vm.ts).
//
// The node has the taint tabernetes.dev/tab with PreferNoSchedule: a pod
// goes to a node from join if there is one, and to the tab if not. Its role
// label node-role.kubernetes.io/browser shows as ROLES browser in kubectl get
// nodes, and it keeps kube-proxy, flannel, CoreDNS and kube-network-policies away. For everything else
// it is a Linux node: many manifests select kubernetes.io/os=linux.
//
// A browser elsewhere (join --remote, web/src/guest.ts) is the same kind of
// node, browser-<n>: its kubelet runs here too, and only the VMs of its pods run
// over there. It has the label tabernetes.dev/guest.

const (
	tabTaint       = "tabernetes.dev/tab"
	roleBrowser    = "node-role.kubernetes.io/browser"
	webgpuResource = "tabernetes.dev/webgpu"
	guestLabel     = "tabernetes.dev/guest"
	// The lease is the heartbeat the node lifecycle controller looks at. The
	// node status is written every 5 minutes, as the kubelet does when
	// nothing changed: every write is a new save of the cluster (state.go).
	tabHeartbeat     = 10 * time.Second
	tabLeaseDuration = 40
)

// gpuInfo is what the page knows about the GPU (gpu.js adapter()).
type gpuInfo struct {
	description, vendor, architecture string
	f16                               bool
}

// gpuAdapter asks the tab for a WebGPU adapter. It returns nil without one.
func gpuAdapter(ctx context.Context, host js.Value) (*gpuInfo, error) {
	gpu := host.Get("gpu")
	if gpu.Type() != js.TypeObject {
		return nil, errors.New("this page has no GPU support")
	}
	v, err := awaitPromise(ctx, gpu.Call("adapter"))
	if err != nil || v.Type() != js.TypeObject {
		return nil, err
	}
	return &gpuInfo{
		description:  v.Get("description").String(),
		vendor:       v.Get("vendor").String(),
		architecture: v.Get("architecture").String(),
		f16:          v.Get("f16").Truthy(),
	}, nil
}

func (g *gpuInfo) String() string {
	for _, s := range []string{g.description, strings.TrimSpace(g.vendor + " " + g.architecture)} {
		if s != "" {
			return s
		}
	}
	return "unknown GPU"
}

// tabNode is the node of a tab. Every tab of the page is one: tab-1, tab-2
// and so on, with 100.80.1.<n>, and a guest is browser-<n>. Joined nodes have 100.80.0.2 to .250 (tunnel.go).
type tabNode struct {
	name, ip string
	host     js.Value // of the session: vm, gpu
	cs       kubernetes.Interface
	gpu      *gpuInfo
	rec      record.EventRecorder
	events   chan tabEvent
	ca       *pki
	podCIDR  *net.IPNet

	mu     sync.Mutex
	pods   map[types.UID]*tabPod
	nextIP int
	back   chan struct{} // closed once the browser of the node answers again, nil while it does (setAway)

	certsOnce sync.Once
	certs     *podcertificate.IssuingManager // certs.go

	cpu    nodeCPU  // stats.go
	counts counters // kubeletmetrics.go

	stop     chan struct{} // closed when the tab is gone
	shutdown func()        // the kubelet API and the event recorder
}

func newTabNode(ctx context.Context, name, ip string, host js.Value) (*tabNode, error) {
	if current == nil {
		return nil, errors.New("the cluster is not ready yet")
	}
	// Without WebGPU, the tab is a node without the resource
	// tabernetes.dev/webgpu: it runs nothing, but it is there.
	gpu, err := gpuAdapter(ctx, host)
	if err != nil {
		fmt.Fprintln(os.Stderr, "tab node: no GPU:", err)
		gpu = nil
	}
	cfg, err := clientcmd.BuildConfigFromFlags("", p("admin.kubeconfig"))
	if err != nil {
		return nil, err
	}
	cfg.UserAgent = "kubelet/" + version.Get().GitVersion + " (tab)"
	// The defaults of the kubelet (kubeAPIQPS, kubeAPIBurst). Those of
	// client-go (5 and 10) ran out during the registration, which polls for
	// the pod CIDR: the first status update of a pod then waited ~0.5 s.
	cfg.QPS, cfg.Burst = 50, 100
	cs, err := kubernetes.NewForConfig(cfg)
	if err != nil {
		return nil, err
	}
	b := record.NewBroadcaster(record.WithContext(context.Background()))
	b.StartRecordingToSink(&typedcorev1.EventSinkImpl{Interface: cs.CoreV1().Events("")})
	n := &tabNode{
		name:   name,
		ip:     ip,
		host:   host,
		cs:     cs,
		gpu:    gpu,
		rec:    b.NewRecorder(scheme.Scheme, corev1.EventSource{Component: "kubelet", Host: name}),
		ca:     current.ca,
		pods:   map[types.UID]*tabPod{},
		events: make(chan tabEvent, 256),
		stop:   make(chan struct{}),
	}
	closeKubelet, err := n.serveKubelet()
	if err != nil {
		b.Shutdown()
		return nil, err
	}
	if err := n.register(ctx); err != nil {
		closeKubelet()
		b.Shutdown()
		return nil, err
	}
	n.shutdown = func() {
		closeKubelet()
		b.Shutdown()
	}
	go n.recordEvents()
	go n.heartbeat()
	n.watchPods()
	return n, nil
}

// close stops the node of a tab that is gone: its informer, its heartbeat,
// its kubelet API and its pods. The VMs of the pods ended with the tab.
func (n *tabNode) close() {
	close(n.stop)
	n.shutdown()
	n.mu.Lock()
	pods := n.pods
	n.pods = map[types.UID]*tabPod{}
	n.mu.Unlock()
	for _, tp := range pods {
		go tp.stop("", "")
	}
}

// nodeStorage is the disk of the node (IMAGE_FS of vm/api/layers.ts).
// Without it, a pod with an ephemeral-storage request finds no node, such as
// the ones of the charts of Bitnami.
const nodeStorage = 4 << 30

// A page on an iPhone may take about 1.5 GB before iOS ends it, and every pod
// is a VM of its own.
const (
	handheldMemory = 1 // GiB
	handheldPods   = 4
)

// guest is what the session tells about the other browser, or undefined.
func (n *tabNode) guest() js.Value {
	if n.host.Type() != js.TypeObject {
		return js.Undefined()
	}
	return n.host.Get("guest")
}

// handheld tells whether the pods run in the browser of a phone or tablet.
func (n *tabNode) handheld() bool {
	guest := n.guest()
	return guest.Type() == js.TypeObject && guest.Get("handheld").Bool()
}

// capacity is what the pods of the tab can ask for.
func (n *tabNode) capacity() corev1.ResourceList {
	nav := js.Global().Get("navigator")
	cpus, deviceMemory := nav.Get("hardwareConcurrency").Int(), nav.Get("deviceMemory")
	mem, pods := 4, int64(8)
	guest := n.guest()
	if guest.Type() == js.TypeObject {
		cpus, deviceMemory = guest.Get("cpus").Int(), guest.Get("memory")
	}
	if deviceMemory.Type() == js.TypeNumber && deviceMemory.Int() > 0 {
		mem = deviceMemory.Int() // Chrome rounds and caps at 8
	}
	if n.handheld() {
		mem, pods = handheldMemory, handheldPods
	}
	capacity := corev1.ResourceList{
		corev1.ResourceCPU:              *resource.NewQuantity(int64(max(cpus, 1)), resource.DecimalSI),
		corev1.ResourceMemory:           *resource.NewQuantity(int64(mem)<<30, resource.BinarySI),
		corev1.ResourceEphemeralStorage: *resource.NewQuantity(nodeStorage, resource.BinarySI),
		corev1.ResourcePods:             *resource.NewQuantity(pods, resource.DecimalSI),
		webgpuResource:                  *resource.NewQuantity(0, resource.DecimalSI),
	}
	if n.gpu != nil {
		capacity[webgpuResource] = *resource.NewQuantity(1, resource.DecimalSI)
	}
	return capacity
}

func (n *tabNode) node() *corev1.Node {
	capacity := n.capacity()
	runtime := n.vmRuntime()
	if n.gpu != nil && runtime == "" {
		runtime = "webgpu://" + n.gpu.String()
	}
	if runtime == "" {
		runtime = "webgpu://none"
	}
	kind, osImage := "browser-tab", browserName()
	guest := n.guest()
	if guest.Type() == js.TypeObject {
		kind, osImage = "browser-guest", guest.Get("browser").String()
	}
	now := metav1.Now()
	cond := func(t corev1.NodeConditionType, s corev1.ConditionStatus, reason, msg string) corev1.NodeCondition {
		return corev1.NodeCondition{Type: t, Status: s, Reason: reason, Message: msg, LastHeartbeatTime: now, LastTransitionTime: now}
	}
	node := &corev1.Node{
		ObjectMeta: metav1.ObjectMeta{
			Name: n.name,
			Labels: map[string]string{
				"kubernetes.io/hostname":           n.name,
				roleBrowser:                        "",
				corev1.LabelOSStable:               "linux",
				corev1.LabelArchStable:             n.vmArch(),
				"node.kubernetes.io/instance-type": kind,
				webgpuResource:                     strconv.FormatBool(n.gpu != nil),
			},
		},
		Spec: corev1.NodeSpec{
			Taints: []corev1.Taint{{Key: tabTaint, Value: "browser", Effect: corev1.TaintEffectPreferNoSchedule}},
		},
		Status: corev1.NodeStatus{
			Capacity:    capacity,
			Allocatable: capacity,
			Conditions: []corev1.NodeCondition{
				cond(corev1.NodeMemoryPressure, corev1.ConditionFalse, "KubeletHasSufficientMemory", "kubelet has sufficient memory available"),
				cond(corev1.NodeDiskPressure, corev1.ConditionFalse, "KubeletHasNoDiskPressure", "kubelet has no disk pressure"),
				cond(corev1.NodePIDPressure, corev1.ConditionFalse, "KubeletHasSufficientPID", "kubelet has sufficient PID available"),
				cond(corev1.NodeReady, corev1.ConditionTrue, "KubeletReady", "the tab is open"),
			},
			Addresses: []corev1.NodeAddress{
				{Type: corev1.NodeInternalIP, Address: n.ip},
				{Type: corev1.NodeHostName, Address: n.name},
			},
			Features: &corev1.NodeFeatures{SupplementalGroupsPolicy: new(true)},
			// what the scheduler wants to know of the kubelet
			DeclaredFeatures: []string{
				string(features.InPlacePodLevelResourcesVerticalScaling),
				string(features.InPlacePodVerticalScalingInitContainers),
				string(features.RestartAllContainersOnContainerExits),
			},
			DaemonEndpoints: corev1.NodeDaemonEndpoints{KubeletEndpoint: corev1.DaemonEndpoint{Port: 10250}},
			NodeInfo: corev1.NodeSystemInfo{
				MachineID:               randToken(32),
				SystemUUID:              randToken(32),
				BootID:                  randToken(32),
				KernelVersion:           n.vmKernel(),
				OSImage:                 osImage,
				ContainerRuntimeVersion: runtime,
				KubeletVersion:          version.Get().GitVersion,
				OperatingSystem:         "linux",
				Architecture:            n.vmArch(),
			},
		},
	}
	if guest.Type() == js.TypeObject {
		node.Labels[guestLabel] = ""
	}
	return node
}

// browserName is "Google Chrome 142", or the user agent where the browser
// does not tell its brands.
func browserName() string {
	nav := js.Global().Get("navigator")
	if d := nav.Get("userAgentData"); d.Type() == js.TypeObject {
		brands := d.Get("brands")
		for i := range brands.Length() {
			b := brands.Index(i)
			name := b.Get("brand").String()
			if !strings.Contains(name, "Brand") && name != "Chromium" {
				return name + " " + b.Get("version").String()
			}
		}
	}
	return nav.Get("userAgent").String()
}

func (n *tabNode) register(ctx context.Context) error {
	want := n.node()
	got, err := n.cs.CoreV1().Nodes().Create(ctx, want, metav1.CreateOptions{})
	if apierrors.IsAlreadyExists(err) {
		got, err = n.cs.CoreV1().Nodes().Get(ctx, n.name, metav1.GetOptions{})
	}
	if err != nil {
		return fmt.Errorf("registering node %s: %w", n.name, err)
	}
	// the node of an earlier visit, whose page had another pod runtime
	system, arch := want.Labels[corev1.LabelOSStable], want.Labels[corev1.LabelArchStable]
	if got.Labels[corev1.LabelOSStable] != system || got.Labels[corev1.LabelArchStable] != arch {
		patch := fmt.Sprintf(`{"metadata":{"labels":{%q:%q,%q:%q}}}`, corev1.LabelOSStable, system, corev1.LabelArchStable, arch)
		if got, err = n.cs.CoreV1().Nodes().Patch(ctx, n.name, types.MergePatchType, []byte(patch), metav1.PatchOptions{}); err != nil {
			return fmt.Errorf("registering node %s: %w", n.name, err)
		}
	}
	if err := n.updateStatus(ctx); err != nil {
		return err
	}
	if err := n.untaintNotReady(ctx); err != nil {
		return err
	}
	// The node IPAM controller gives the node its pod CIDR right after the
	// registration.
	cidr := got.Spec.PodCIDR
	if cidr == "" {
		if cidr, err = n.waitPodCIDR(ctx, got.ResourceVersion); err != nil {
			return fmt.Errorf("the node got no pod CIDR: %w", err)
		}
	}
	_, n.podCIDR, err = net.ParseCIDR(cidr)
	return err
}

// waitPodCIDR watches the node from the resource version rv on until it has a pod CIDR.
// Often it has one by now, and the watch starts with that change.
func (n *tabNode) waitPodCIDR(ctx context.Context, rv string) (cidr string, err error) {
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	nodes := &cache.ListWatch{WatchFuncWithContext: func(ctx context.Context, o metav1.ListOptions) (apiwatch.Interface, error) {
		o.FieldSelector = "metadata.name=" + n.name
		return n.cs.CoreV1().Nodes().Watch(ctx, o)
	}}
	_, err = watchtools.Until(ctx, rv, nodes, func(e apiwatch.Event) (bool, error) {
		node, ok := e.Object.(*corev1.Node)
		if !ok || e.Type == apiwatch.Deleted {
			return false, fmt.Errorf("the watch of the node told %s", e.Type)
		}
		cidr = node.Spec.PodCIDR
		return cidr != "", nil
	})
	return cidr, err
}

// untaintNotReady takes the taint node.kubernetes.io/not-ready off the
// node. The admission plugin TaintNodesByCondition puts it on every new
// node, and the node lifecycle controller takes it off once it sees the node
// Ready. After the start of the cluster that controller comes up seconds
// after the prompt (4.7 s on a first visit, 1.6 s after a reload, headless
// Chromium): a pod created meanwhile failed to schedule ("untolerated
// taint") and then waited for the back-off of the scheduler as well. The
// tab node is Ready from its registration on (updateStatus), and that is all
// the controller checks.
func (n *tabNode) untaintNotReady(ctx context.Context) error {
	return retry.RetryOnConflict(retry.DefaultRetry, func() error {
		node, err := n.cs.CoreV1().Nodes().Get(ctx, n.name, metav1.GetOptions{})
		if err != nil {
			return err
		}
		var taints []corev1.Taint
		for _, t := range node.Spec.Taints {
			if t.Key != corev1.TaintNodeNotReady {
				taints = append(taints, t)
			}
		}
		if len(taints) == len(node.Spec.Taints) {
			return nil
		}
		node.Spec.Taints = taints
		_, err = n.cs.CoreV1().Nodes().Update(ctx, node, metav1.UpdateOptions{})
		return err
	})
}

func (n *tabNode) updateStatus(ctx context.Context) error {
	return retry.RetryOnConflict(retry.DefaultRetry, func() error {
		node, err := n.cs.CoreV1().Nodes().Get(ctx, n.name, metav1.GetOptions{})
		if err != nil {
			return err
		}
		fresh := n.node().Status
		// The node of an earlier visit keeps its IDs. The rest is of this
		// visit: the browser, and the runtime that the page chose.
		if old := node.Status.NodeInfo; old.MachineID != "" {
			fresh.NodeInfo.MachineID, fresh.NodeInfo.SystemUUID, fresh.NodeInfo.BootID = old.MachineID, old.SystemUUID, old.BootID
		}
		// keep the transition times of conditions that did not change
		for i, c := range fresh.Conditions {
			for _, old := range node.Status.Conditions {
				if old.Type == c.Type && old.Status == c.Status {
					fresh.Conditions[i].LastTransitionTime = old.LastTransitionTime
				}
			}
		}
		node.Status = fresh
		_, err = n.cs.CoreV1().Nodes().UpdateStatus(ctx, node, metav1.UpdateOptions{})
		return err
	})
}

// setAway says that the browser elsewhere that runs the pods of the node does not answer (web/src/guest.ts), or
// that it does again. Its kubelet runs here and would not notice. As with a machine without network, the
// lease ends, so the node becomes NotReady after a while, and the pods run on.
func (n *tabNode) setAway(out bool) {
	n.mu.Lock()
	defer n.mu.Unlock()
	if out == (n.back != nil) {
		return
	}
	if out {
		n.back = make(chan struct{})
		return
	}
	close(n.back)
	n.back = nil
}

// away returns nil while the browser of the node answers, or a channel that is closed once it does again.
func (n *tabNode) away() <-chan struct{} {
	n.mu.Lock()
	defer n.mu.Unlock()
	return n.back
}

// returned makes the node Ready again. The node lifecycle controller has marked its pods as not ready together
// with the node, and leaves it to the kubelet to take that back.
func (n *tabNode) returned(ctx context.Context) {
	if err := n.updateStatus(ctx); err != nil {
		fmt.Fprintln(os.Stderr, "tab node: status:", err)
	}
	for _, tp := range n.allPods() {
		go tp.update()
	}
}

// heartbeat renews the node lease and the status for as long as the tab is
// open. It runs where the control plane runs: in the shared worker, whose
// timers do not slow down with a hidden tab, or in the tab itself.
func (n *tabNode) heartbeat() {
	ctx := context.Background()
	var lease *coordinationv1.Lease
	for i := 0; ; i++ {
		if back := n.away(); back != nil {
			select {
			case <-n.stop:
				return
			case <-back:
				n.returned(ctx)
			}
		}
		var err error
		if lease, err = renewLease(ctx, n.cs, n.name, lease); err != nil {
			lease = nil
			if !apierrors.IsNotFound(err) {
				fmt.Fprintln(os.Stderr, "tab node: lease:", err)
			}
		}
		if i%30 == 29 {
			if err := n.updateStatus(ctx); err != nil {
				fmt.Fprintln(os.Stderr, "tab node: status:", err)
			}
		}
		select {
		case <-n.stop:
			return
		case <-time.After(tabHeartbeat):
		}
	}
}

// renewLease renews the lease of a tab node, or creates it. last is what it
// returned the last time, or nil. Like the kubelet, it reads the lease only when
// somebody else changed or deleted it.
func renewLease(ctx context.Context, cs kubernetes.Interface, name string, last *coordinationv1.Lease) (*coordinationv1.Lease, error) {
	leases := cs.CoordinationV1().Leases(corev1.NamespaceNodeLease)
	now := metav1.NewMicroTime(time.Now())
	if last != nil {
		last = last.DeepCopy()
		last.Spec.RenewTime = &now
		if l, err := leases.Update(ctx, last, metav1.UpdateOptions{}); err == nil {
			return l, nil
		}
	}
	l, err := leases.Get(ctx, name, metav1.GetOptions{})
	switch {
	case apierrors.IsNotFound(err):
		node, err := cs.CoreV1().Nodes().Get(ctx, name, metav1.GetOptions{})
		if err != nil {
			return nil, err
		}
		return leases.Create(ctx, &coordinationv1.Lease{
			ObjectMeta: metav1.ObjectMeta{
				Name:            name,
				Namespace:       corev1.NamespaceNodeLease,
				OwnerReferences: []metav1.OwnerReference{{APIVersion: "v1", Kind: "Node", Name: name, UID: node.UID}},
			},
			Spec: coordinationv1.LeaseSpec{
				HolderIdentity:       ptr.To(name),
				LeaseDurationSeconds: ptr.To(int32(tabLeaseDuration)),
				RenewTime:            &now,
			},
		}, metav1.CreateOptions{})
	case err != nil:
		return nil, err
	}
	l.Spec.RenewTime = &now
	return leases.Update(ctx, l, metav1.UpdateOptions{})
}

// watchPods runs the pods the scheduler binds to the tab.
func (n *tabNode) watchPods() {
	f := informers.NewSharedInformerFactoryWithOptions(n.cs, 0, informers.WithTweakListOptions(func(o *metav1.ListOptions) {
		o.FieldSelector = "spec.nodeName=" + n.name
	}))
	inf := f.Core().V1().Pods().Informer()
	inf.AddEventHandler(cache.ResourceEventHandlerFuncs{
		AddFunc:    func(o any) { n.sync(o.(*corev1.Pod)) },
		UpdateFunc: func(_, o any) { n.sync(o.(*corev1.Pod)) },
		DeleteFunc: func(o any) {
			if d, ok := o.(cache.DeletedFinalStateUnknown); ok {
				o = d.Obj
			}
			if pod, ok := o.(*corev1.Pod); ok {
				n.forget(pod.UID)
			}
		},
	})
	f.Start(n.stop)
}

func (n *tabNode) sync(pod *corev1.Pod) {
	n.mu.Lock()
	tp := n.pods[pod.UID]
	if tp == nil && pod.DeletionTimestamp == nil && pod.Status.Phase != corev1.PodSucceeded && pod.Status.Phase != corev1.PodFailed {
		reason, msg := n.admit(pod)
		tp = n.newPod(pod)
		if reason != "" {
			tp.reject(reason, msg)
		}
		n.pods[pod.UID] = tp
		go tp.run()
	} else if tp != nil {
		tp.saw(pod)
		if len(pod.Spec.EphemeralContainers) > 0 {
			// kubectl debug adds ephemeral containers to a running pod
			go tp.debug(pod)
		}
		tp.deadline(pod)
		tp.relabel(pod)
		tp.setImages(pod)
		n.resize(tp, pod)
		if podstatus.NeedToReconcilePodReadiness(pod) {
			go tp.update()
		}
	}
	n.retryResizes() // pod may have ended
	n.mu.Unlock()
	if pod.DeletionTimestamp != nil {
		go n.terminate(pod, tp)
	}
}

// terminate stops the pod within its grace period and removes it, as the
// kubelet does once the containers are gone. It is called for every change
// of a deleted pod: a later call can only shorten the period.
func (n *tabNode) terminate(pod *corev1.Pod, tp *tabPod) {
	if tp != nil {
		tp.mu.Lock()
		again := tp.deleted
		tp.deleted = true
		tp.mu.Unlock()
		tp.shutdown(podGrace(pod))
		if again {
			return
		}
		tp.stop("Killing", "Stopping container ")
	}
	err := n.cs.CoreV1().Pods(pod.Namespace).Delete(context.Background(), pod.Name, metav1.DeleteOptions{
		GracePeriodSeconds: ptr.To(int64(0)),
		Preconditions:      &metav1.Preconditions{UID: &pod.UID},
	})
	if err != nil && !apierrors.IsNotFound(err) && !apierrors.IsConflict(err) {
		fmt.Fprintln(os.Stderr, "tab node: deleting pod:", err)
	}
}

func (n *tabNode) forget(uid types.UID) {
	n.mu.Lock()
	tp := n.pods[uid]
	delete(n.pods, uid)
	n.retryResizes()
	n.mu.Unlock()
	if tp != nil {
		if n.certs != nil {
			n.certs.ForgetPod(context.Background(), tp.pod)
		}
		tp.stop("", "")
		n.counts.forget(probeTotal, series("pod_uid", string(uid)))
	}
}

func (n *tabNode) podByName(namespace, name string) *tabPod {
	n.mu.Lock()
	defer n.mu.Unlock()
	for _, tp := range n.pods {
		if tp.namespace == namespace && tp.name == name {
			return tp
		}
	}
	return nil
}

// allocateIP hands out the next address of the pod CIDR that no pod of the
// tab has. n.mu is held.
func (n *tabNode) allocateIP() string {
	base := n.podCIDR.IP.To4()
	used := map[string]bool{}
	for _, tp := range n.pods {
		used[tp.ip] = true
	}
	var ip string
	for range 250 {
		n.nextIP++
		ip = net.IPv4(base[0], base[1], base[2], byte(2+(n.nextIP-1)%250)).String()
		if !used[ip] {
			break
		}
	}
	return ip
}

// logBuffer keeps the output of a container for kubectl logs. Line numbers
// count from the start, also after old lines were dropped.
type logBuffer struct {
	mu      sync.Mutex
	lines   []logLine
	dropped int // lines
	gone    int // their bytes
	part    []byte
	wake    chan struct{}
	done    chan struct{}
}

type logLine struct {
	t       time.Time
	text    string
	partial bool
}

func (l logLine) size() int {
	if l.partial {
		return len(l.text)
	}
	return len(l.text) + 1
}

func newLogBuffer() *logBuffer {
	return &logBuffer{wake: make(chan struct{}), done: make(chan struct{})}
}

func (b *logBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	select {
	case <-b.done:
		return 0, io.ErrClosedPipe
	default:
	}
	seen := len(b.part) // without a newline
	b.part = append(b.part, p...)
	for {
		i := bytes.IndexByte(b.part[seen:], '\n')
		if i < 0 {
			break
		}
		b.lines = append(b.lines, logLine{t: time.Now(), text: string(b.part[:seen+i])})
		b.part = b.part[seen+i+1:]
		seen = 0
	}
	b.trim()
	close(b.wake)
	b.wake = make(chan struct{})
	return len(p), nil
}

// finish keeps the last fragment and ends followers of this container run.
func (b *logBuffer) finish() {
	b.mu.Lock()
	defer b.mu.Unlock()
	select {
	case <-b.done:
		return
	default:
	}
	if len(b.part) > 0 {
		b.lines = append(b.lines, logLine{t: time.Now(), text: string(b.part), partial: true})
		b.part = nil
	}
	b.trim()
	close(b.done)
	close(b.wake)
}

func (b *logBuffer) trim() {
	if len(b.lines) > 5000 {
		b.dropped += len(b.lines) - 4000
		for _, l := range b.lines[:len(b.lines)-4000] {
			b.gone += l.size()
		}
		b.lines = append([]logLine(nil), b.lines[len(b.lines)-4000:]...)
	}
}

// since returns the lines from number i on, the number after the last one,
// and a channel that is closed when more arrive.
func (b *logBuffer) since(i int) ([]logLine, int, <-chan struct{}) {
	b.mu.Lock()
	defer b.mu.Unlock()
	j := min(max(i-b.dropped, 0), len(b.lines))
	return append([]logLine(nil), b.lines[j:]...), b.dropped + len(b.lines), b.wake
}

// size is what the log takes.
func (b *logBuffer) size() int {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.bytes(len(b.lines)) - b.gone + len(b.part)
}

// start returns how many bytes come before the line number i.
func (b *logBuffer) start(i int) int {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.bytes(i - b.dropped)
}

// bytes counts what came before the line with the index i of b.lines.
func (b *logBuffer) bytes(i int) int {
	n := b.gone
	for _, l := range b.lines[:min(max(i, 0), len(b.lines))] {
		n += l.size()
	}
	return n
}

// between returns the bytes from number i to number j, as far as they are
// still there.
func (b *logBuffer) between(i, j int) []byte {
	b.mu.Lock()
	defer b.mu.Unlock()
	var out []byte
	at := b.gone
	add := func(s string) {
		if from, to := max(i-at, 0), min(j-at, len(s)); from < to {
			out = append(out, s[from:to]...)
		}
		at += len(s)
	}
	for _, l := range b.lines {
		add(l.text)
		if !l.partial {
			add("\n")
		}
	}
	add(string(b.part))
	return out
}

// wait returns once n bytes are there, or all of them of a container that has
// ended. It returns false if that takes longer than d.
func (b *logBuffer) wait(ctx context.Context, n int, d time.Duration) bool {
	late := time.After(d)
	for {
		b.mu.Lock()
		have, wake := b.bytes(len(b.lines))+len(b.part), b.wake
		b.mu.Unlock()
		select {
		case <-b.done:
			return true
		default:
		}
		if have >= n {
			return true
		}
		select {
		case <-b.done:
		case <-wake:
		case <-late:
			return false
		case <-ctx.Done():
			return false
		}
	}
}

// tail returns the last lines, at most n of them and size bytes.
func (b *logBuffer) tail(n, size int) string {
	b.mu.Lock()
	defer b.mu.Unlock()
	var s strings.Builder
	for _, l := range b.lines[max(0, len(b.lines)-n):] {
		s.WriteString(l.text + "\n")
	}
	s.Write(b.part)
	out := s.String()
	return out[max(0, len(out)-size):]
}

var _ io.Writer = (*logBuffer)(nil)

type tabEvent struct {
	ref                  *corev1.ObjectReference
	typ, reason, message string
}

// event records an event of the node. It never blocks: a JS callback may
// call it.
func (n *tabNode) event(ref *corev1.ObjectReference, typ, reason, message string) {
	select {
	case n.events <- tabEvent{ref, typ, reason, message}:
	default:
	}
}

// recordEvents hands the events to the recorder, one per millisecond. The
// recorder names an event after the time in nanoseconds, and the clock of
// js/wasm counts milliseconds: two events in the same millisecond would get
// the same name, and the second one would be lost.
func (n *tabNode) recordEvents() {
	var last time.Time
	for {
		var e tabEvent
		select {
		case e = <-n.events:
		case <-n.stop:
			return
		}
		for !time.Now().Truncate(time.Millisecond).After(last) {
			time.Sleep(time.Millisecond)
		}
		n.rec.Event(e.ref, e.typ, e.reason, e.message)
		last = time.Now().Truncate(time.Millisecond)
	}
}
