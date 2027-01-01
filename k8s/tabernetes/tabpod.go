package main

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/apimachinery/pkg/util/resourceversion"
	"k8s.io/client-go/util/retry"
	podutil "k8s.io/kubernetes/pkg/api/v1/pod"
	podstatus "k8s.io/kubernetes/pkg/kubelet/status"
	kubetypes "k8s.io/kubernetes/pkg/kubelet/types"
	"k8s.io/kubernetes/pkg/util/parsers"
	"k8s.io/utils/ptr"
)

// A pod on the tab node. A container image runs in a VM (vm.go): it is
// the sandbox of the pod, and its init starts the containers on command, as
// the kubelet asks containerd: the init containers one after the other (a
// sidecar, an init container with restartPolicy Always, keeps running), then
// the containers, and later the ephemeral containers of kubectl debug. The
// kubelet side here pulls the strings: restarts with back-off, probes,
// statuses and events, with the messages of the kubelet.
//
// The language model of webllm.go is a workload of its own: a pod with one
// container.

// workload is what runs in place of a container that is no image: the
// language model of webllm.go.
type workload interface {
	// start loads the workload and returns once it runs. It reports the
	// download to pull, and writes to log (kubectl logs) once that is done.
	start(ctx context.Context, log io.Writer, pull *imagePull) error
	// exec runs a command of the workload (kubectl exec).
	exec(ctx context.Context, cmd []string, in io.Reader, out, errOut io.Writer) error
	dialer
	stop()
	// imageID tells kubectl describe what runs.
	imageID() string
	// runtime names what runs it, for the container ID.
	runtime() string
}

// dialer is what runs a pod: port-forward and the cluster network connect
// to its ports.
type dialer interface {
	// dial connects to a port of the pod (kubectl port-forward).
	dial(port int32) (net.Conn, error)
}

const (
	backoffStart = 10 * time.Second
	backoffMax   = 5 * time.Minute
)

// unsupportedPod is the reason of a pod that the tab cannot run at all.
const unsupportedPod = "UnsupportedPod"

// sysctlForbidden is the reason of a pod with a sysctl that the kubelet refuses.
const sysctlForbidden = "SysctlForbidden"

type ctrKind int

const (
	ctrInit ctrKind = iota
	ctrRegular
	ctrEphemeral
)

// tabCtr is a container of a tab pod.
type tabCtr struct {
	tp      *tabPod
	spec    corev1.Container
	kind    ctrKind
	sidecar bool   // an init container with restartPolicy Always
	target  string // of kubectl debug --target: a container whose processes it sees
	index   int    // in the VM (init.c), -1 before it is there
	ref     *corev1.ObjectReference

	// under tp.mu
	status    corev1.ContainerStatus
	logs      *logBuffer
	prev      *logBuffer // of the run before: kubectl logs --previous
	seen      int        // the bytes of logs that a client has, at seenAt (unseen)
	seenAt    time.Time
	backoff   time.Duration
	run       int // counts the runs; the probes of an old run are ignored
	gen       int // the VM of the last run
	runAt     time.Time
	probes    context.CancelFunc
	live      context.CancelFunc // ends the startup and the liveness probe
	startupOK bool
	ready     bool
	done      bool // terminated for good
	pull      *imagePull
	pending   bool                        // a start is under way
	up        bool                        // its process runs in the VM
	ended     chan struct{}               // closed once the last run that was up ended
	imageStop int                         // the stop signal of the image, 0 for none
	imageUser *string                     // the user of the image, once it is there
	held      bool                        // it starts once imageUser is known
	renew     bool                        // it ends to start again with other resources (resize.go)
	actual    corev1.ResourceRequirements // the ones that the last run has
	told      bool                        // the events of the pull are those of the next start
	// the image that the VM has for c, which may be another one than the one
	// of the pod (reimage.go)
	vmImage     string
	late        bool // the VM goes on without it when its image does not come
	pullBackoff time.Duration
	configErr   string // the last error of its config that the events tell
	tries       int    // counts the tries to bring it into the VM
}

// tabPod is a pod on the tab node.
type tabPod struct {
	n               *tabNode
	uid             types.UID
	namespace, name string
	ref             *corev1.ObjectReference
	ip              string
	hostname        string
	imageVols       []*imageVol
	pod             *corev1.Pod     // as it was bound, for env, volumes and the downward API
	spec            *corev1.PodSpec // for DNS and /etc/hosts (clusternet.go)
	ctrs            []*tabCtr       // init containers, containers, ephemeral containers
	ignored         []string        // what the pod asks for and the tab node does not have
	ctx             context.Context
	cancel          context.CancelFunc

	mu         sync.Mutex
	w          dialer // what runs the pod, once a container started
	phase      corev1.PodPhase
	reason     string // of the pod, when it was rejected or took too long
	message    string
	rejected   string // why the node does not run the pod at all
	started    metav1.Time
	vmGen      int         // the run of the sandbox that starts now
	endedGen   int         // the last run that ended (endVolumes); volumeUsersMu protects it
	specGen    int64       // the generation of the pod that the containers follow
	push       sync.Mutex  // one status update at a time
	newest     *corev1.Pod // the newest one that the API server told, under mu; nobody may change it
	down       *shutdown   // the containers end for good (lifecycle.go)
	restarting bool        // all containers restart (restart.go)
	vmMemory   int64       // of the VM, in bytes
	vmReserve  int64       // what vmMemory can become in this VM
	resizing   podResize   // resize.go
	deleted    bool        // the API object is about to go (terminate)
	expiry     *time.Timer // activeDeadlineSeconds (lifecycle.go)
	expires    *int64
	files      map[string][]vmFile // the volumes with files in the VM, by name (volumes.go)
	tokens     map[string]podToken
	refresh    chan struct{}
	configs    chan struct{} // a ConfigMap or Secret of the pod changed (configSoon)
	changed    chan struct{} // the image of a container changed (reimage.go)

	// events of the VM and the probes for the loop of the pod (runVM)
	evMu   sync.Mutex
	evs    []podEvent
	notify chan struct{}
}

func (n *tabNode) newPod(pod *corev1.Pod) *tabPod {
	ctx, cancel := context.WithCancel(context.Background())
	tp := &tabPod{
		n:         n,
		uid:       pod.UID,
		namespace: pod.Namespace,
		name:      pod.Name,
		ref:       &corev1.ObjectReference{Kind: "Pod", APIVersion: "v1", Namespace: pod.Namespace, Name: pod.Name, UID: pod.UID},
		ip:        n.allocateIP(),
		hostname:  pod.Name,
		pod:       pod.DeepCopy(),
		spec:      pod.Spec.DeepCopy(),
		ctx:       ctx,
		cancel:    cancel,
		phase:     corev1.PodPending,
		started:   metav1.Now(),
		specGen:   pod.Generation,
		notify:    make(chan struct{}, 1),
		newest:    pod,
		refresh:   make(chan struct{}, 1),
		configs:   make(chan struct{}, 1),
		changed:   make(chan struct{}, 1),
	}
	if pod.Spec.HostNetwork {
		tp.ip, tp.hostname = n.ip, n.name
	} else if h := pod.Spec.HostnameOverride; h != nil {
		tp.hostname, tp.spec.Subdomain = *h, ""
	} else if pod.Spec.Hostname != "" {
		tp.hostname = pod.Spec.Hostname
	}
	if len(tp.hostname) > 63 { // as truncatePodHostnameIfNeeded of the kubelet
		tp.hostname = strings.TrimRight(tp.hostname[:63], "-.")
	}
	for _, c := range pod.Spec.InitContainers {
		tc := tp.addCtr(c, ctrInit)
		tc.sidecar = c.RestartPolicy != nil && *c.RestartPolicy == corev1.ContainerRestartPolicyAlways
	}
	for _, c := range pod.Spec.Containers {
		tp.addCtr(c, ctrRegular)
	}
	for _, e := range pod.Spec.EphemeralContainers {
		tp.addEphemeral(e)
	}
	webllm := false
	for _, c := range tp.ctrs {
		if _, ok := webllmModel(c.spec.Image); ok {
			webllm = true
		}
	}
	if webllm && (len(pod.Spec.Containers) != 1 || len(tp.ctrs) != 1) {
		tp.reject(unsupportedPod, "a pod with the language model of "+webllmRepo+" has exactly one container")
	}
	if err := verifySysctls(pod); err != nil {
		tp.reject(sysctlForbidden, "forbidden sysctl: "+err.Error())
	}
	tp.ignored = unsupportedVolumes(pod)
	return tp
}

// reject ends a new pod that the node does not run, as rejectPod of the kubelet.
func (tp *tabPod) reject(reason, msg string) {
	tp.rejected, tp.phase, tp.reason, tp.message = msg, corev1.PodFailed, reason, "Pod was rejected: "+msg
}

func (tp *tabPod) addCtr(c corev1.Container, kind ctrKind) *tabCtr {
	field := map[ctrKind]string{ctrInit: "spec.initContainers", ctrRegular: "spec.containers", ctrEphemeral: "spec.ephemeralContainers"}[kind]
	ref := *tp.ref
	ref.FieldPath = field + "{" + c.Name + "}"
	tc := &tabCtr{tp: tp, spec: c, kind: kind, index: -1, ref: &ref, logs: newLogBuffer()}
	waiting := "ContainerCreating"
	if kind == ctrRegular && len(tp.spec.InitContainers) > 0 || kind == ctrInit {
		waiting = "PodInitializing"
	}
	tc.status = corev1.ContainerStatus{
		Name:    c.Name,
		Image:   c.Image,
		State:   corev1.ContainerState{Waiting: &corev1.ContainerStateWaiting{Reason: waiting}},
		Started: ptr.To(false),
	}
	tp.ctrs = append(tp.ctrs, tc)
	return tc
}

// addEphemeral adds a container of kubectl debug.
func (tp *tabPod) addEphemeral(e corev1.EphemeralContainer) *tabCtr {
	c := tp.addCtr(corev1.Container(e.EphemeralContainerCommon), ctrEphemeral)
	c.target = e.TargetContainerName
	return c
}

// container finds a container by name; "" is the first container.
func (tp *tabPod) container(name string) *tabCtr {
	for _, c := range tp.ctrs {
		if c.kind == ctrRegular && name == "" || c.spec.Name == name {
			return c
		}
	}
	return nil
}

// main is the first container, the one of a pod with one container.
func (tp *tabPod) main() *tabCtr { return tp.container("") }

func (tp *tabPod) event(typ, reason, msg string) {
	tp.n.event(tp.ref, typ, reason, msg)
}

func (c *tabCtr) event(typ, reason, msg string) {
	c.tp.n.event(c.ref, typ, reason, msg)
}

// run runs the pod until it is done or deleted.
func (tp *tabPod) run() {
	if tp.rejected != "" {
		tp.update()
		tp.event(corev1.EventTypeWarning, tp.reason, tp.rejected)
		return
	}
	// The status manager of the kubelet writes the status on its own while
	// the pod starts. Here too: the VM need not wait for two requests to
	// the API server. Every update writes the state of the moment, so a
	// late one does not undo a newer one (push orders them).
	go tp.update()
	tp.deadline(tp.pod)
	if limitsStorage(tp.pod) {
		go tp.watchStorage()
	}
	if len(tp.ignored) > 0 {
		tp.event(corev1.EventTypeWarning, "Unsupported", "the tab node has no "+strings.Join(tp.ignored, ", ")+"; the containers start without")
	}
	if l := emptyHostPaths(tp.pod); len(l) > 0 {
		tp.event(corev1.EventTypeWarning, "Unsupported", "the tab node has no files of its own for its pods: volume "+strings.Join(l, ", ")+" belongs to this pod alone and starts empty")
	}
	if model, ok := webllmModel(tp.main().spec.Image); ok {
		tp.runWorkload(model)
		return
	}
	if !tp.n.hasVM() {
		c := tp.main()
		msg := fmt.Sprintf("the tab node runs no containers, only images that run in the browser: "+webllmRepo+"<model> (not %q)", c.spec.Image)
		c.event(corev1.EventTypeWarning, "Failed", msg)
		tp.setWaiting(c, "ErrImagePull", msg)
		return
	}
	if why := tp.n.vmUnsupported(); why != "" {
		// as the kubelet reports a container runtime that starts no sandbox
		msg := "Failed to create pod sandbox: " + why
		tp.event(corev1.EventTypeWarning, "FailedCreatePodSandBox", msg)
		for _, c := range tp.ctrs {
			tp.setWaiting(c, "CreatePodSandboxError", msg)
		}
		return
	}
	for {
		why := tp.noRuntime(tp.ctx)
		if why == "" {
			break
		}
		tp.event(corev1.EventTypeWarning, "FailedCreatePodSandBox", "Failed to create pod sandbox: "+why)
		select {
		case <-tp.ctx.Done():
			return
		case <-time.After(10 * time.Second):
		}
	}
	tp.runVM()
}

// noRuntime is why the pod does not get the runtime of its RuntimeClass, or "".
// A tab has one runtime. It is also called runc, as on a node with containerd
// alone, because that is what most manifests ask for.
func (tp *tabPod) noRuntime(ctx context.Context) string {
	name := ptr.Deref(tp.pod.Spec.RuntimeClassName, "")
	if name == "" {
		return ""
	}
	rc, err := tp.n.cs.NodeV1().RuntimeClasses().Get(ctx, name, metav1.GetOptions{})
	if err != nil {
		return err.Error()
	}
	if rc.Handler == vmName || rc.Handler == "runc" {
		return ""
	}
	return fmt.Sprintf("rpc error: code = Unknown desc = failed to get sandbox runtime: no runtime for %q is configured", rc.Handler)
}

// invalidImage tells whether the image of c has no valid name, as the image
// manager of the kubelet does.
func (tp *tabPod) invalidImage(c *tabCtr) bool {
	_, _, _, err := parsers.ParseImageName(c.spec.Image)
	if err == nil {
		return false
	}
	msg := fmt.Sprintf("Failed to apply default image tag %q: %v", c.spec.Image, err)
	c.event(corev1.EventTypeWarning, "InspectFailed", msg)
	c.event(corev1.EventTypeWarning, "Failed", "Error: InvalidImageName")
	tp.setWaiting(c, "InvalidImageName", msg)
	return true
}

// runWorkload runs the language model and restarts it after a failure, with
// the same back-off as the kubelet.
func (tp *tabPod) runWorkload(model string) {
	ctx := tp.ctx
	c := tp.main()
	backoff := backoffStart
	for ctx.Err() == nil {
		tp.mu.Lock()
		logs := tp.newRun(c)
		tp.mu.Unlock()
		w, err := newWebLLM(tp, model)
		if err != nil {
			c.event(corev1.EventTypeWarning, "Failed", err.Error())
			tp.setWaiting(c, "ErrImagePull", err.Error())
			logs.finish()
			return
		}
		pull := c.newPull()
		err = w.start(ctx, logs, pull)
		if ctx.Err() != nil {
			w.stop()
			logs.finish()
			return
		}
		if err != nil {
			w.stop()
			if !pull.wasPulled() {
				logs.finish()
				// the download failed: the kubelet calls that a failed pull
				tp.pullFailed(c, err)
				if first := failedPullFor(backoff); tp.sleep(first) {
					tp.pullBackOff(c, err)
					tp.sleep(backoff - first)
				}
				backoff = min(backoff*2, backoffMax)
				continue
			}
			fmt.Fprintln(logs, "error:", err)
			c.event(corev1.EventTypeWarning, "Failed", err.Error())
			restart := tp.restarts(c, 1)
			if !restart {
				tp.mu.Lock()
				tp.phase = corev1.PodFailed
				tp.mu.Unlock()
			}
			tp.setTerminated(c, 1, "Error", err.Error(), restart)
			if !restart || !tp.backOff(c, &backoff) {
				return
			}
			continue
		}
		pull.done(0)
		c.event(corev1.EventTypeNormal, "Started", "Started container "+c.spec.Name)
		tp.mu.Lock()
		tp.w = w
		tp.mu.Unlock()
		tp.mu.Lock()
		tp.phase = corev1.PodRunning
		tp.mu.Unlock()
		tp.setRunning(c, w.imageID(), w.runtime())
		return
	}
}

// pullFailed tells that the image of c did not come, as the kubelet does.
func (tp *tabPod) pullFailed(c *tabCtr, err error) {
	if _, ok := errors.AsType[errNeverPull](err); ok {
		c.event(corev1.EventTypeWarning, "ErrImageNeverPull", err.Error())
		tp.setWaiting(c, "ErrImageNeverPull", err.Error())
		return
	}
	c.event(corev1.EventTypeWarning, "Failed", fmt.Sprintf("Failed to pull image %q: %v", c.spec.Image, err))
	c.event(corev1.EventTypeWarning, "Failed", "Error: ErrImagePull")
	tp.setWaiting(c, "ErrImagePull", err.Error())
}

// failedPullFor is how long a failed pull is ErrImagePull, before it becomes
// ImagePullBackOff for the rest of its back-off. The kubelet tells that with
// its next sync of the pod: at once after the first pull, because the sandbox
// is new, and after ten seconds or more later.
func failedPullFor(backoff time.Duration) time.Duration {
	if backoff <= backoffStart {
		return time.Second
	}
	return 10 * time.Second
}

// pullBackOff is the state after a failed pull, while the kubelet waits.
func (tp *tabPod) pullBackOff(c *tabCtr, err error) {
	if _, ok := errors.AsType[errNeverPull](err); ok {
		return
	}
	c.event(corev1.EventTypeNormal, "BackOff", fmt.Sprintf("Back-off pulling image %q", c.spec.Image))
	c.event(corev1.EventTypeWarning, "Failed", "Error: ImagePullBackOff")
	tp.setWaiting(c, "ImagePullBackOff", fmt.Sprintf("Back-off pulling image %q: ErrImagePull: %v", c.spec.Image, err))
}

// sleep waits for d; false if the pod is gone meanwhile.
func (tp *tabPod) sleep(d time.Duration) bool {
	select {
	case <-tp.ctx.Done():
		return false
	case <-time.After(d):
		return true
	}
}

// newRun starts a new log for a run of c: the last one stays for kubectl
// logs --previous. tp.mu is held.
func (tp *tabPod) newRun(c *tabCtr) *logBuffer {
	select {
	case <-c.logs.done:
		c.prev = c.logs
		c.logs = newLogBuffer()
	default:
	}
	c.run++
	c.seen, c.seenAt = 0, time.Now()
	c.renew, c.actual = false, c.spec.Resources
	return c.logs
}

// backOff waits before c starts again, as CrashLoopBackOff. It returns
// false if the pod is gone meanwhile.
func (tp *tabPod) backOff(c *tabCtr, backoff *time.Duration) bool {
	tp.crashLoop(c, *backoff)
	if !tp.sleep(*backoff) {
		return false
	}
	*backoff = min(*backoff*2, backoffMax)
	return true
}

// crashLoop is the state of c while it waits for a restart.
func (tp *tabPod) crashLoop(c *tabCtr, d time.Duration) {
	msg := fmt.Sprintf("back-off %s restarting failed container=%s pod=%s_%s(%s)", d, c.spec.Name, tp.name, tp.namespace, tp.uid)
	c.event(corev1.EventTypeWarning, "BackOff", "Back-off restarting failed container "+c.spec.Name+" in pod "+tp.name+"_"+tp.namespace+"("+string(tp.uid)+")")
	tp.setWaiting(c, "CrashLoopBackOff", msg)
}

// errNeverPull is the error of a container whose image is not present, with
// the pull policy Never.
type errNeverPull struct{ error }

// imagePull tells the events of a container what the kubelet would say
// about an image pull.
type imagePull struct {
	say     func(typ, reason, msg string)
	name    string // of the container, "" for an image volume
	image   string
	t0      time.Time
	mu      sync.Mutex
	pulling bool // the download started
	pulled  bool // the download is done
	created bool // the container was created from it
	held    int  // why it cannot be created yet: waitForVolumes, waitForConfig
}

func newPull(say func(typ, reason, msg string), image string) *imagePull {
	return &imagePull{say: say, image: image, t0: time.Now()}
}

func (c *tabCtr) newPull() *imagePull {
	p := newPull(c.event, c.spec.Image)
	p.name = c.spec.Name
	return p
}

// fetching says that the image downloads, not that the browser has it.
func (p *imagePull) fetching() {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.pulling || p.pulled {
		return
	}
	p.pulling = true
	p.say(corev1.EventTypeNormal, "Pulling", fmt.Sprintf("Pulling image %q", p.image))
}

// done says that the download is complete, with its size if known. Without
// a download, the image was already there.
func (p *imagePull) done(size int64) { p.finish(size, 0, true) }

// finish is done; created tells whether the container was created from it, and
// took how long the page needed for the download, which may have begun before
// it was the turn of the container.
func (p *imagePull) finish(size int64, took time.Duration, created bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.pulled {
		return
	}
	p.pulled = true
	image := p.image
	if p.pulling {
		d := max(time.Since(p.t0), took).Truncate(time.Millisecond)
		p.say(corev1.EventTypeNormal, "Pulled", fmt.Sprintf("Successfully pulled image %q in %v (%v including waiting). Image size: %d bytes.", image, d, d, size))
	} else {
		p.say(corev1.EventTypeNormal, "Pulled", fmt.Sprintf("Container image %q already present on machine and can be accessed by the pod", image))
	}
	if created && p.held == 0 {
		p.create()
	}
}

func (p *imagePull) create() {
	p.created = true
	p.say(corev1.EventTypeNormal, "Created", "Created container: "+p.name)
}

// hold keeps the container from being created, for the reason why.
func (p *imagePull) hold(why int, held bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	was := p.held
	if held {
		p.held |= why
		return
	}
	p.held &^= why
	if was != 0 && p.held == 0 && p.pulled && !p.created {
		p.create()
	}
}

// wasPulled reports whether the download was done.
func (p *imagePull) wasPulled() bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.pulled
}

// stop ends the pod. With a reason, it tells the events of the containers
// that run.
func (tp *tabPod) stop(reason, msg string) {
	tp.cancel()
	tp.mu.Lock()
	w := tp.w
	tp.w = nil
	var running []*tabCtr
	for _, c := range tp.ctrs {
		if c.status.State.Running != nil {
			running = append(running, c)
		}
		if c.probes != nil {
			c.probes()
		}
	}
	tp.mu.Unlock()
	if reason != "" {
		for _, c := range running {
			c.event(corev1.EventTypeNormal, reason, msg+c.spec.Name)
		}
	}
	if s, ok := w.(interface{ stop() }); ok {
		s.stop()
	}
	for _, c := range tp.ctrs {
		c.logs.finish()
	}
}

// running is what runs the pod, or nil before a container started.
func (tp *tabPod) running() dialer {
	tp.mu.Lock()
	defer tp.mu.Unlock()
	return tp.w
}

func (tp *tabPod) setWaiting(c *tabCtr, reason, msg string) {
	tp.mu.Lock()
	c.status.State = corev1.ContainerState{Waiting: &corev1.ContainerStateWaiting{Reason: reason, Message: msg}}
	c.status.Ready, c.status.Started = false, ptr.To(false)
	c.ready, c.startupOK = false, false
	tp.mu.Unlock()
	tp.update()
}

// setTerminated records that c ended. Unless it restarts, it is done. With a
// new image or other resources it still counts as running, and ready, until it
// starts: the kubelet writes the next status when it is done with the restart.
// (And the API server refuses to let a container leave the state Terminated if
// its restart policy would not start it again.)
func (tp *tabPod) setTerminated(c *tabCtr, code int, reason, msg string, restart bool) {
	tp.n.counts.inc(terminatedContainers, series("container_type", containerTypes[c.kind], "exit_code", strconv.Itoa(code), "reason", reason))
	tp.mu.Lock()
	logs := c.logs
	now := metav1.Now()
	t := &corev1.ContainerStateTerminated{ExitCode: int32(code), Reason: reason, Message: msg, StartedAt: now, FinishedAt: now, ContainerID: c.status.ContainerID}
	if r := c.status.State.Running; r != nil {
		t.StartedAt = r.StartedAt
	}
	again := restart && (c.renamed() || c.renew) && c.status.State.Running != nil
	if !again {
		c.status.State = corev1.ContainerState{Terminated: t}
		c.status.Ready, c.status.Started = false, ptr.To(false)
		c.ready, c.startupOK = false, false
	}
	if c.probes != nil {
		c.probes()
		c.probes = nil
	}
	if restart {
		c.status.LastTerminationState = corev1.ContainerState{Terminated: t}
		c.status.RestartCount++
	} else {
		c.done = true
		tp.settle()
	}
	up, ended := c.up, c.ended
	c.up = false
	tp.mu.Unlock()
	logs.finish()
	if !again {
		tp.update()
	}
	if up {
		close(ended)
	}
}

// settle sets the phase of the pod once all containers are done. It returns
// whether they are. tp.mu is held.
func (tp *tabPod) settle() bool {
	failed := false
	for _, c := range tp.ctrs {
		if c.kind != ctrRegular {
			continue
		}
		if !c.done {
			return false
		}
		t := c.status.State.Terminated
		failed = failed || t != nil && t.ExitCode != 0
	}
	if tp.reason != "" {
		return true // the pod failed as a whole
	}
	tp.phase = corev1.PodSucceeded
	if failed {
		tp.phase = corev1.PodFailed
	}
	return true
}

func (tp *tabPod) setRunning(c *tabCtr, imageID, runtime string) {
	tp.n.counts.inc(startedContainers, series("container_type", containerTypes[c.kind]))
	tp.mu.Lock()
	c.runAt = time.Now()
	// The init containers run again in a new sandbox. The status shows that
	// only if the API server allows it.
	if t := c.status.State.Terminated; t == nil || podutil.ContainerShouldRestart(c.spec, *tp.spec, t.ExitCode) {
		c.status.State = corev1.ContainerState{Running: &corev1.ContainerStateRunning{StartedAt: metav1.Now()}}
	}
	// without a startup probe the container counts as started at once,
	// without a readiness probe as ready once started (probes.go)
	c.startupOK = c.spec.StartupProbe == nil
	c.ready = c.startupOK && c.spec.ReadinessProbe == nil
	c.status.Started = ptr.To(c.startupOK)
	c.status.Ready = c.ready
	if imageID != "" {
		c.status.ImageID = imageID
	}
	c.status.ContainerID = runtime + "://" + containerID(tp.uid, c.spec.Name, c.run)
	tp.mu.Unlock()
	tp.update()
}

// containerID is unique per run of a container, 64 hex digits as with
// containerd.
func containerID(uid types.UID, name string, run int) string {
	return fmt.Sprintf("%x", sha256.Sum256(fmt.Appendln(nil, uid, name, run)))
}

// saw keeps pod for the next update, if it is newer than the one that is there.
func (tp *tabPod) saw(pod *corev1.Pod) {
	tp.mu.Lock()
	defer tp.mu.Unlock()
	if tp.newest != nil {
		if c, err := resourceversion.CompareResourceVersion(pod.ResourceVersion, tp.newest.ResourceVersion); err != nil || c <= 0 {
			return
		}
	}
	tp.newest = pod
}

// update writes the status of the pod. It starts from the newest pod that the node has
// seen: when somebody else wrote it meanwhile, the API server answers with a conflict,
// and the pod is read.
func (tp *tabPod) update() {
	tp.push.Lock()
	defer tp.push.Unlock()
	pods := tp.n.cs.CoreV1().Pods(tp.namespace)
	write := func(pod *corev1.Pod) error {
		tp.apply(pod)
		pod, err := pods.UpdateStatus(context.Background(), pod, metav1.UpdateOptions{})
		if err == nil {
			tp.saw(pod)
		}
		return err
	}
	tp.mu.Lock()
	newest := tp.newest
	tp.mu.Unlock()
	// without a resource version there would be no conflict
	if newest != nil && newest.ResourceVersion != "" {
		if err := write(newest.DeepCopy()); err == nil || apierrors.IsNotFound(err) {
			return
		}
	}
	err := retry.RetryOnConflict(retry.DefaultRetry, func() error {
		pod, err := pods.Get(context.Background(), tp.name, metav1.GetOptions{})
		if err != nil {
			return err
		}
		if pod.UID != tp.uid {
			return nil
		}
		return write(pod)
	})
	if err != nil && !apierrors.IsNotFound(err) {
		fmt.Fprintln(os.Stderr, "tab node: pod status:", err)
	}
}

// apply sets the status of pod as the kubelet would.
func (tp *tabPod) apply(pod *corev1.Pod) {
	s, old := &pod.Status, pod.Status.DeepCopy()
	tp.mu.Lock()
	phase, reason, message, specGen := tp.phase, tp.reason, tp.message, tp.specGen
	restarting := tp.restarting
	if (phase == corev1.PodSucceeded || phase == corev1.PodFailed) && slices.ContainsFunc(tp.ctrs, func(c *tabCtr) bool { return c.up && c.kind != ctrEphemeral }) {
		phase, reason, message = corev1.PodRunning, "", "" // the containers still stop
	}
	var inits, regular, ephemeral []corev1.ContainerStatus
	for _, c := range tp.ctrs {
		cs := *c.status.DeepCopy()
		cs.Ready = c.ready
		cs.Started = ptr.To(c.startupOK && cs.State.Running != nil)
		c.setResources(&cs)
		cs.VolumeMounts = mountStatuses(c.spec.VolumeMounts)
		switch c.kind {
		case ctrInit:
			if t := cs.State.Terminated; !c.sidecar {
				cs.Ready = t != nil && t.ExitCode == 0
			}
			inits = append(inits, cs)
		case ctrRegular:
			if phase == corev1.PodRunning && cs.State.Waiting != nil && cs.LastTerminationState.Terminated == nil {
				phase = corev1.PodPending // until all of them have run
			}
			regular = append(regular, cs)
		case ctrEphemeral:
			cs.Ready, cs.Started = false, nil
			ephemeral = append(ephemeral, cs)
		}
	}
	tp.setResources(s)
	resizes := []*corev1.PodCondition{tp.resizing.pending, tp.resizing.progress}
	tp.mu.Unlock()

	s.Phase, s.Reason, s.Message, s.ObservedGeneration = phase, reason, message, specGen
	s.HostIP, s.HostIPs = tp.n.ip, []corev1.HostIP{{IP: tp.n.ip}}
	s.PodIP, s.PodIPs = tp.ip, []corev1.PodIP{{IP: tp.ip}}
	s.StartTime = &tp.started
	if tp.rejected == "" {
		s.InitContainerStatuses, s.ContainerStatuses, s.EphemeralContainerStatuses = inits, regular, ephemeral
	}

	all := slices.Concat(inits, regular)
	sandbox := corev1.PodCondition{Type: corev1.PodReadyToStartContainers, Status: corev1.ConditionTrue}
	if phase == corev1.PodSucceeded || phase == corev1.PodFailed {
		sandbox.Status, sandbox.Reason, sandbox.Message = corev1.ConditionFalse, kubetypes.PodSandboxNotReadyReason, kubetypes.PodSandboxNotReadyMsgSandboxNotReady
	}
	own := []corev1.PodCondition{
		sandbox,
		podstatus.GeneratePodInitializedCondition(pod, old, all, phase),
		podstatus.GeneratePodReadyCondition(pod, old, old.Conditions, all, phase),
		podstatus.GenerateContainersReadyCondition(pod, old, all, phase),
		{Type: corev1.PodScheduled, Status: corev1.ConditionTrue},
	}
	if podutil.AllContainersCouldRestart(tp.spec) {
		c := corev1.PodCondition{Type: corev1.AllContainersRestarting, Status: corev1.ConditionFalse}
		if restarting {
			c.Status, c.Reason, c.Message = corev1.ConditionTrue, podstatus.RestartAllContainersStarted, "container exited with restart policy rule"
		}
		own = append(own, c)
	}
	for _, c := range resizes {
		if c != nil {
			own = append(own, *c)
		}
	}
	// the conditions of others, such as the ones of readiness gates, stay
	s.Conditions = slices.DeleteFunc(s.Conditions, func(c corev1.PodCondition) bool { return kubetypes.PodConditionByKubelet(c.Type) })
	for _, c := range own {
		c.ObservedGeneration, c.LastTransitionTime = specGen, metav1.Now()
		if _, o := podutil.GetPodConditionFromList(old.Conditions, c.Type); o != nil && o.Status == c.Status {
			c.LastTransitionTime = o.LastTransitionTime
		}
		s.Conditions = append(s.Conditions, c)
	}
}
