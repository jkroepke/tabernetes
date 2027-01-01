package main

import (
	"context"
	"errors"
	"fmt"
	"net"
	"slices"
	"strconv"
	"sync"
	"sync/atomic"
	"syscall/js"
	"time"

	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/util/wait"
	"k8s.io/kubernetes/pkg/securitycontext"
	"k8s.io/kubernetes/pkg/util/parsers"
	"k8s.io/utils/ptr"
)

// A container image on the tab node runs on a Linux kernel that is compiled
// to WebAssembly (vm/), one per pod. The programs of the image,
// linux/arm64, run on an emulated CPU; the kernel does not. The page pulls
// the image from a pull-through mirror of Docker Hub (Docker Hub sends no CORS
// headers), unpacks the layers into the image store of the browser and boots
// the kernel with them as its root file system (ctab/vm.ts, podworker.ts,
// vm/api). This VM is the sandbox of the pod: its PID 1
// (vm/init) starts and stops its containers as runc would, on the
// command of the kubelet here. The console of the VM is the log of the first
// container, port-forward reaches the ports of the pod through the network
// card of the VM.

// vmName is the container runtime of the images, in the runtime version of
// the node, the container IDs and as the handler of a RuntimeClass: ctab,
// containers in a tab, a name like crun.
const vmName = "ctab"

// vmPod is the VM of a pod.
type vmPod struct {
	tp    *tabPod
	gen   int      // the run of the sandbox; events of an old one are dropped
	h     js.Value // the handle of vm.ts start()
	funcs []js.Func
	ids   map[int]string // image IDs by container index
	next  int            // the index of the next container (kubectl debug)

	stopped bool
	gone    chan struct{} // closed by stop
	kept    bool          // keepVolumes runs
	udp     atomic.Bool   // it has sent UDP to a Service (recheckUDP)
}

// hasVM tells whether the tab can run container images (ctab/vm.ts).
func (n *tabNode) hasVM() bool {
	return n.host.Get("vm").Type() == js.TypeObject
}

// vmUnsupported is why the browser runs no container images although the page
// has the files: it lacks a feature that the kernel needs (ctab/vm.ts).
func (n *tabNode) vmUnsupported() string {
	return n.host.Get("vm").Get("unsupported").String()
}

// vmKernel is the version of the kernel of the pods, or "-" if the tab runs
// no container images.
func (n *tabNode) vmKernel() string {
	if !n.hasVM() {
		return "-"
	}
	return n.host.Get("vm").Get("version").String()
}

// vmRuntime is the container runtime of the node, as kubectl get nodes -o
// wide shows it, or "" if the tab runs no container images. It has the version
// of Tabernetes: the one of the kernel is in a column of its own.
func (n *tabNode) vmRuntime() string {
	if !n.hasVM() {
		return ""
	}
	return vmName + "://" + tabernetesVersion()
}

// vmArch is the architecture of the node: the one of the images that it runs.
// Without container images it is "wasm": the node itself is the browser.
func (n *tabNode) vmArch() string {
	if !n.hasVM() {
		return "wasm"
	}
	return "arm64"
}

// gateway is the first address of the pod CIDR of the node, as a bridge
// would have it.
func (n *tabNode) gateway() string {
	ip := n.podCIDR.IP.To4()
	return net.IPv4(ip[0], ip[1], ip[2], ip[3]+1).String()
}

// nodeGateway is the gateway of a pod in the host network: an address in the
// /24 of the tab nodes that none of them has.
const nodeGateway = "100.80.1.254"

func (tp *tabPod) gateway() string {
	if tp.spec != nil && tp.spec.HostNetwork {
		return nodeGateway
	}
	return tp.n.gateway()
}

// podEvent is what happens to a pod: an event of its VM, a probe result, a
// timer of a restart, a container of kubectl debug.
type podEvent struct {
	kind    string
	gen     int
	i       int     // the container in the VM
	ctr     *tabCtr // for probe, restart and add
	run     int     // the run of ctr, for probes
	code    int
	msg     string
	log     string // the termination message, for exit
	size    int64
	imageID string
	user    string
	oom     bool
	took    time.Duration // of a pull
	pull    bool
	never   bool
	volume  string // that failed, for error
	ok      bool

	identity *corev1.ContainerUser // for started
}

// post hands e to the loop of the pod. It never blocks: a JS callback may
// call it.
func (tp *tabPod) post(e podEvent) {
	tp.evMu.Lock()
	tp.evs = append(tp.evs, e)
	tp.evMu.Unlock()
	select {
	case tp.notify <- struct{}{}:
	default:
	}
}

func (tp *tabPod) drain() []podEvent {
	tp.evMu.Lock()
	defer tp.evMu.Unlock()
	evs := tp.evs
	tp.evs = nil
	return evs
}

// vmContainer is a container for the page (podworker.ts): what the image
// config of the image does not say.
func (tp *tabPod) vmContainer(c *tabCtr, env []string) map[string]any {
	strs := toAny[string]
	m := map[string]any{
		"index": c.index,
		"name":  c.spec.Name,
		"image": c.spec.Image,
		// the API server defaults it: Always for :latest, else IfNotPresent
		"pullPolicy": string(c.spec.ImagePullPolicy),
		"command":    strs(expandAll(c.spec.Command, env)),
		"args":       strs(expandAll(c.spec.Args, env)),
		"env":        strs(env),
		"workingDir": c.spec.WorkingDir,
		"stdin":      c.spec.Stdin,
		"stdinOnce":  c.spec.StdinOnce,
		"tty":        c.spec.TTY,
		"console":    c == tp.main(),
		"user":       tp.user(c),
		"mounts":     tp.vmMounts(c, env),
		// what the program may do (security.go)
		"groups":          toAny(tp.groups()),
		"strictGroups":    tp.strictGroups(),
		"noNewPrivileges": securitycontext.AddNoNewPrivileges(c.security()),
		"readOnly":        ptr.Deref(c.security().ReadOnlyRootFilesystem, false),
		"terminationLog":  c.spec.TerminationMessagePath,
	}
	if caps, ok := c.capabilities(); ok {
		m["capabilities"] = strs(caps)
	}
	// kubectl debug --target: the debug container sees the processes of that one
	if t := tp.container(c.target); c.target != "" && t != nil {
		m["target"] = t.index
	}
	return m
}

func toAny[T any](l []T) []any {
	out := make([]any, len(l))
	for i, v := range l {
		out[i] = v
	}
	return out
}

// firstCtrs are the containers that start with a new VM: the first init
// container, or else the containers, up to the first one with a postStart hook
// (startFrom). The others come into the VM when it is their turn (startCtr),
// as with the kubelet: what an init container makes, for example a Secret for
// the env of a container, is there then. tp.mu is held.
func (tp *tabPod) firstCtrs() []*tabCtr {
	var first []*tabCtr
	for _, c := range tp.ctrs {
		if c.kind == ctrInit || c.kind == ctrRegular && len(tp.spec.InitContainers) == 0 && !c.done {
			first = append(first, c)
			if c.kind == ctrInit || c.hasPostStart() {
				break
			}
		}
	}
	return first
}

// several tells whether the pod has more than one container. The VM then goes
// on without the ones whose image or config is missing.
func (tp *tabPod) several() bool {
	return len(tp.spec.InitContainers)+len(tp.spec.Containers) > 1
}

// startVM starts the VM of the pod with its first containers.
func (tp *tabPod) startVM(gen int) *vmPod {
	tp.mu.Lock()
	tp.vmGen = gen
	tp.mu.Unlock()
	tp.n.counts.inc(startedPods, "")
	v := &vmPod{tp: tp, gen: gen, ids: map[int]string{}, gone: make(chan struct{})}
	host := tp.n.host.Get("vm")
	cfg, pending := tp.localConfig()
	var containers, start, early []any
	tp.mu.Lock()
	tp.vmMemory = vmMemory(tp.spec, tp.n.defaultMemory())
	tp.vmReserve = max(tp.vmMemory, tp.n.defaultMemory())
	for _, c := range tp.ctrs {
		if c.kind == ctrEphemeral {
			// kubectl debug containers do not come back with a new sandbox
			continue
		}
		c.told, c.renew, c.configErr, c.pullBackoff = false, false, "", 0
		// init containers run again, containers that are done do not
		c.done = c.done && c.kind == ctrRegular
		c.leaveVM()
		c.pull, c.status.Image = nil, c.spec.Image
	}
	first := tp.firstCtrs()
	var invalid []*tabCtr
	for _, c := range first {
		c.gen = gen
		if _, _, _, err := parsers.ParseImageName(c.spec.Image); err != nil {
			invalid = append(invalid, c)
			continue
		}
		c.index = v.next
		v.next++
		c.pull = c.newPull()
		c.vmImage, c.late = c.spec.Image, tp.several()
		var env []string
		if !pending {
			env = cfg.env[c.spec.Name]
		}
		containers = append(containers, tp.vmContainer(c, env))
		// one with runAsNonRoot may wait for the user of its image, or not
		// start at all (startCtr)
		if c.verifyNonRoot("") != nil {
			c.held, c.imageUser = true, nil
			continue
		}
		start = append(start, c.index)
		tp.newRun(c)
		c.pending = true
	}
	for _, c := range tp.ctrs {
		if c.kind != ctrEphemeral && !c.done && !slices.Contains(first, c) {
			early = append(early, map[string]any{"image": c.spec.Image, "pullPolicy": string(c.spec.ImagePullPolicy)})
		}
	}
	imageVols := tp.newImageVols()
	tp.mu.Unlock()
	opts := map[string]any{
		"hostname":  tp.sandboxHostname(),
		"ip":        tp.ip,
		"gateway":   tp.gateway(),
		"nodeFiles": tp.nodeFilesJS(),
		// what the network card hands to the cluster network (clusternet.go)
		"clusterCIDRs": []any{clusterCIDR, serviceCIDR, nodeCIDR, lbCIDR},
		"serviceIPs":   otherIPsJS(),
		"clusterDNS":   clusterDNSIP,
		"memory":       tp.vmMemory,
		"reserve":      tp.vmReserve,
		"cpus":         podCPUs(tp.spec),
		"containers":   containers,
		"several":      tp.several(),
		"early":        early,
		"imageVolumes": imageVols,
		"start":        start,
		// the containers see the processes of each other
		"sharePID": ptr.Deref(tp.spec.ShareProcessNamespace, false) || tp.spec.HostPID,
		"sysctls":  tp.sysctls(),
	}
	if !pending {
		opts["config"] = tp.configJS(cfg)
	}
	// may the pod reach names outside the cluster (netpol.go)? Not known
	// before the first pod started: then it may, until Go tells it.
	if allowed, known := egressAllowed(tp.ip); known {
		opts["egress"] = allowed
	}
	v.h = host.Call("start", js.ValueOf(opts), js.ValueOf(v.callbacks()))
	v.h.Set("from", js.ValueOf([]any{tp.ip})) // the other pods take packets with this address from it
	addVM(v)
	if pending {
		go tp.resolveConfig(v)
	}
	for _, c := range invalid {
		tp.post(podEvent{kind: "restart", gen: gen, ctr: c, run: c.run, i: -1})
	}
	return v
}

// configRetry is the time between two tries to read what the config of a
// container or a volume needs.
const configRetry = 2 * time.Second

// resolveConfig reads the ConfigMaps and Secrets of the pod and asks for
// its token while the images come, and hands them to the VM. It tries again
// while a volume is missing, as the kubelet does. Without a part of its env,
// only the container waits, unless it is the only one.
func (tp *tabPod) resolveConfig(v *vmPod) {
	hold := func(held bool) {
		tp.mu.Lock()
		ctrs := slices.Clone(tp.ctrs)
		tp.mu.Unlock()
		for _, c := range ctrs {
			if c.pull != nil {
				c.pull.hold(waitForConfig, held)
			}
		}
	}
	// A sandbox that ended must not take the volumes: the next one asks for itself.
	ctx, cancel := context.WithCancel(tp.ctx)
	defer cancel()
	go func() {
		select {
		case <-v.gone:
			cancel()
		case <-ctx.Done():
		}
	}()
	var last string
	var quiet time.Time // until then, a volume that another pod has is no error
	for ctx.Err() == nil {
		cfg, err := tp.apiConfig(ctx, v.gen)
		var busy *volumeBusy
		if errors.As(err, &busy) {
			if quiet.IsZero() {
				quiet = time.Now().Add(volumeSoon)
			}
			if waitVolume(ctx, busy, time.Until(quiet)) {
				continue // the pod before wrote its volume back
			}
		}
		if v.stopped || ctx.Err() != nil {
			return
		}
		if err == nil && len(cfg.errs) > 0 && !tp.several() {
			err = cfg.errs[0]
		}
		if err == nil {
			hold(false)
			v.h.Call("config", tp.configJS(cfg))
			for _, e := range cfg.errs {
				if e.ctr.pull == nil {
					continue // its image has no valid name, so it is not in the VM
				}
				e.ctr.pull.hold(waitForConfig, true)
				tp.post(podEvent{kind: "config", gen: v.gen, ctr: e.ctr, i: -1, msg: e.Error()})
			}
			return
		}
		if msg := err.Error(); msg != last {
			last = msg
			var ce *configError
			if errors.As(err, &ce) && ce.ctr != nil {
				if ce.ctr.pull != nil {
					ce.ctr.pull.hold(waitForConfig, true)
				}
				ce.ctr.event(corev1.EventTypeWarning, "Failed", "Error: "+ce.Error())
				tp.setWaiting(ce.ctr, "CreateContainerConfigError", ce.Error())
			} else {
				hold(true)
				tp.event(corev1.EventTypeWarning, "FailedMount", err.Error())
			}
		}
		if busy != nil {
			waitVolume(ctx, busy, configRetry)
			// two pods that want the volumes of each other must not try in step
			sleepContext(ctx, wait.Jitter(20*time.Millisecond, 2))
		} else {
			watchConfigs() // the missing one may come before the next try
			select {
			case <-tp.configs:
			case <-ctx.Done():
			case <-time.After(configRetry):
			}
		}
	}
}

// volumeSoon is how long a pod waits for the volume of another one before it says so: a pod
// that replaces another one starts while that one still writes the volume back.
const volumeSoon = 500 * time.Millisecond

// waitVolume waits until the sandbox that has the volume let go of it, at most for d, and
// tells whether it did.
func waitVolume(ctx context.Context, busy *volumeBusy, d time.Duration) bool {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-busy.freed:
		return true
	case <-ctx.Done():
	case <-t.C:
	}
	return false
}

func sleepContext(ctx context.Context, d time.Duration) {
	select {
	case <-ctx.Done():
	case <-time.After(d):
	}
}

// jsText is v as a string, "" for undefined.
func jsText(v js.Value) string {
	if v.Type() != js.TypeString {
		return ""
	}
	return v.String()
}

func (v *vmPod) callbacks() map[string]any {
	tp := v.tp
	post := func(e podEvent) {
		e.gen = v.gen
		tp.post(e)
	}
	// A panic in a callback would end the whole control plane. A call that
	// does not fit (an argument is missing, or has another type) is an error
	// of this pod only.
	fn := func(f func(a []js.Value)) js.Func {
		jf := js.FuncOf(func(_ js.Value, a []js.Value) any {
			defer func() {
				if r := recover(); r != nil {
					post(podEvent{kind: "error", i: -1, msg: fmt.Sprintf("a message of the VM worker: %v", r)})
				}
			}()
			f(a)
			return nil
		})
		v.funcs = append(v.funcs, jf)
		return jf
	}
	return map[string]any{
		"pulling": fn(func(a []js.Value) { post(podEvent{kind: "pulling", i: a[0].Int()}) }),
		"pulled": fn(func(a []js.Value) {
			e := podEvent{kind: "pulled", i: a[0].Int(), imageID: a[1].Get("imageID").String(), size: int64(a[1].Get("size").Float()), msg: a[1].Get("stopSignal").String(), user: jsText(a[1].Get("user"))}
			if ms := a[1].Get("ms"); ms.Type() == js.TypeNumber {
				e.took = time.Duration(ms.Float() * float64(time.Millisecond))
			}
			post(e)
		}),
		"started": fn(func(a []js.Value) {
			post(podEvent{kind: "started", i: a[0].Int(), identity: containerUser(a[1].Get("identity"))})
			// the informers of the cluster network and the policies start
			// a moment after the first pod of a session, so that they do not
			// slow down its status (a DNS query or a connection of a pod
			// starts them at once)
			time.AfterFunc(2*time.Second, func() { clusterNet(context.Background()) })
		}),
		// the console: the first container, and the kernel
		"console": fn(func(a []js.Value) { tp.writeLog(tp.main(), a[0].String()) }),
		"log": fn(func(a []js.Value) {
			if c := tp.ctrAt(a[0].Int()); c != nil {
				tp.writeLog(c, a[1].String())
			}
		}),
		"exit": fn(func(a []js.Value) {
			post(podEvent{kind: "exit", i: a[0].Int(), code: a[1].Int(), msg: a[2].String(), log: a[3].String(), oom: a[4].Bool()})
		}),
		"memory": fn(func(a []js.Value) {
			post(podEvent{kind: "memory", i: -1, size: int64(a[0].Float()), msg: a[1].String()})
		}),
		// the pod opens a connection into the cluster network
		"dial": fn(func(a []js.Value) {
			go v.outbound(a[0].Int(), corev1.Protocol(a[1].String()), a[2].String(), a[3].Int(), a[4].String())
		}),
		"dns": fn(func(a []js.Value) {
			q := make([]byte, a[0].Length())
			js.CopyBytesToGo(q, a[0])
			reply := a[1]
			go v.resolve(q, reply)
		}),
		// a persistent volume could not be saved (volume.ts): again after a minute, as long as it lasts
		"unsaved": fn(func(a []js.Value) {
			tp.event(corev1.EventTypeWarning, "VolumeSaveFailed", unsavedMessage(a[0].String(), a[1].String()))
		}),
		"error": fn(func(a []js.Value) {
			post(podEvent{kind: "error", msg: a[0].String(), pull: a[1].Truthy(), never: a[2].Truthy(), i: a[3].Int(), volume: a[4].String()})
		}),
	}
}

// writeLog adds output of c to its log.
func (tp *tabPod) writeLog(c *tabCtr, s string) {
	tp.mu.Lock()
	logs := c.logs
	tp.mu.Unlock()
	logs.Write([]byte(s))
}

// ctrAt is the container with the index i in the VM.
func (tp *tabPod) ctrAt(i int) *tabCtr {
	tp.mu.Lock()
	defer tp.mu.Unlock()
	for _, c := range tp.ctrs {
		if c.index == i {
			return c
		}
	}
	return nil
}

func (v *vmPod) command(line string) {
	if v.h.Type() == js.TypeObject {
		v.h.Call("command", line)
	}
}

// kill signals the processes of a container.
func (v *vmPod) kill(c *tabCtr, sig int) {
	v.command(fmt.Sprintf("kill %d %d", c.index, sig))
}

func (v *vmPod) stop() {
	if v.stopped {
		return
	}
	v.stopped = true
	close(v.gone)
	v.tp.endVolumes(v.gen)
	removeVM(v)
	// the worker writes the persistent volumes back first (vm.ts), then the
	// volumes are free for the next sandbox or pod
	release := sync.OnceFunc(func() { v.tp.releaseVolumes(v.gen) })
	time.AfterFunc(10*time.Second, release) // a worker that is gone with its tab
	if v.h.Type() == js.TypeObject {
		var done js.Func
		done = js.FuncOf(func(js.Value, []js.Value) any { release(); done.Release(); return nil })
		if p := v.h.Call("stop"); p.Type() == js.TypeObject {
			p.Call("then", done, done)
		} else {
			release()
		}
	} else {
		release()
	}
	funcs := v.funcs
	v.funcs = nil
	// the worker may still have sent messages that are not delivered yet
	time.AfterFunc(time.Minute, func() {
		for _, f := range funcs {
			f.Release()
		}
	})
}

type driveResult int

const (
	driveDone  driveResult = iota // the pod ended, or it is gone
	driveRetry                    // a new sandbox after the back-off
	driveAgain                    // a new sandbox at once, an image or the memory changed
)

// runVM runs the pod in a VM, and in a new one after the VM failed or an
// image did not come.
func (tp *tabPod) runVM() {
	backoff := backoffStart
	for gen := 1; tp.waitForNames(); gen++ {
		v := tp.startVM(gen)
		res, backOff := tp.drive(v)
		v.stop()
		tp.mu.Lock()
		if tp.w == v {
			tp.w = nil
		}
		tp.mu.Unlock()
		if res != driveDone {
			tp.endDebug()
		}
		switch res {
		case driveDone:
			return
		case driveAgain:
			backoff = backoffStart
			continue
		}
		if tp.waitRetry(backoff, backOff) {
			backoff = min(backoff*2, backoffMax)
		} else {
			backoff = backoffStart
		}
	}
}

// waitRetry waits for d, and with backOff tells the state of the wait after a
// failed pull. It returns false if the pod has another image: no reason to wait.
func (tp *tabPod) waitRetry(d time.Duration, backOff func()) bool {
	if backOff != nil {
		first := failedPullFor(d)
		if !tp.waitRetry(first, nil) {
			return false
		}
		if tp.ctx.Err() == nil {
			backOff()
		}
		d -= first
	}
	select {
	case <-tp.ctx.Done():
		return true
	case <-tp.changed:
		return false
	case <-time.After(d):
		return true
	}
}

// drive runs the containers of the pod in the VM v until the pod ends or
// the VM fails. After a failed pull, backOff tells the state of the wait.
func (tp *tabPod) drive(v *vmPod) (res driveResult, backOff func()) {
	var inits []*tabCtr
	for _, c := range tp.ctrs {
		if c.kind == ctrInit {
			inits = append(inits, c)
		}
	}
	next := 0             // the init container that runs, or len(inits)
	var again *podRestart // while all containers restart
	tp.mu.Lock()
	tp.restarting = false
	tp.mu.Unlock()
	// advance goes on after the init container next completed (or started,
	// a sidecar): the next one, or the containers. The status says so already.
	advance := func(c *tabCtr) {
		if next >= len(inits) || inits[next] != c {
			return
		}
		next++
		if next < len(inits) {
			tp.startCtr(v, inits[next])
			return
		}
		tp.startFrom(v, nil)
	}
	// up goes on once c runs and its postStart hook is done.
	up := func(c *tabCtr) {
		tp.mu.Lock()
		c.pending = false
		if c.kind == ctrRegular {
			tp.phase = corev1.PodRunning
		}
		run := c.run
		tp.mu.Unlock()
		tp.setRunning(c, v.ids[c.index], vmName)
		tp.startProbes(v, c, run)
		tp.resized()
		if c.sidecar && c.spec.StartupProbe == nil {
			advance(c)
		}
	}
	for {
		select {
		case <-tp.ctx.Done():
			return driveDone, nil
		case <-tp.notify:
		}
		for _, e := range tp.drain() {
			if e.gen != v.gen && !slices.Contains([]string{"add", "image", "resize"}, e.kind) {
				continue
			}
			c := e.ctr
			if c == nil && e.i >= 0 {
				c = tp.ctrAt(e.i)
			}
			if again != nil && slices.Contains([]string{"image", "poststart", "probe", "resize", "memory", "restart"}, e.kind) {
				continue // the containers end and start as new
			}
			switch e.kind {
			case "image":
				if !tp.imageChanged(v, c) {
					return driveAgain, nil
				}
			case "resize":
				if tp.actuate(v) {
					return driveAgain, nil
				}
			case "memory":
				if tp.memorySet(v, e.size, e.msg) {
					return driveAgain, nil
				}
			case "pulling":
				if vol := tp.imageVolAt(e.i); vol != nil {
					vol.pull.fetching()
				} else if c != nil && c.pull != nil {
					c.pull.fetching()
				}
			case "pulled":
				if vol := tp.imageVolAt(e.i); vol != nil {
					tp.imageVolPulled(vol, e.size)
				} else if c != nil && c.pull != nil {
					v.ids[e.i] = e.imageID
					tp.mu.Lock()
					c.imageStop, c.imageUser = parseSignal(e.msg), &e.user
					held := c.held
					c.held, c.told, c.pullBackoff = false, held, 0
					tp.mu.Unlock()
					c.pull.finish(e.size, e.took, c.verifyNonRoot(e.user) == nil)
					if held {
						tp.startCtr(v, c)
					}
				}
			case "started":
				if c == nil {
					// its place was given to another image meanwhile
					v.command(fmt.Sprintf("kill %d 9", e.i))
					break
				}
				tp.mu.Lock()
				tp.w = v
				c.up, c.ended = true, make(chan struct{})
				c.runAt = time.Now()
				c.status.User = e.identity
				tp.mu.Unlock()
				c.event(corev1.EventTypeNormal, "Started", "Started container "+c.spec.Name)
				if !v.kept {
					v.kept = true
					go tp.keepVolumes(v)
				}
				if again != nil {
					tp.mu.Lock()
					c.pending = false
					tp.mu.Unlock()
					again.kill(v, c)
					break
				}
				tp.replace(v, c) // its image changed while it started
				tp.mu.Lock()
				resized := tp.resizing.progress != nil
				tp.mu.Unlock()
				if resized && tp.actuate(v) {
					return driveAgain, nil
				}
				if !c.hasPostStart() {
					up(c)
					break
				}
				go tp.postStart(v, c)
			case "poststart":
				// The container counts as running only now, and the next one
				// starts, as with the kubelet.
				tp.mu.Lock()
				current := e.run == c.run && c.up
				tp.mu.Unlock()
				if current {
					up(c)
					if c.kind == ctrRegular {
						tp.startFrom(v, c)
					}
				}
			case "exit":
				if c == nil {
					break
				}
				reason, msg := "Completed", ""
				switch {
				case e.msg != "":
					// the kubelet tells the error of runc only in the events
					reason = "StartError"
					msg = "failed to create containerd task: failed to create shim task: OCI runtime create failed: " +
						"runc create failed: unable to start container process: error during container init: " + e.msg + ": unknown"
					c.event(corev1.EventTypeWarning, "Failed", "Error: "+msg)
				case e.oom:
					reason = "OOMKilled"
				case e.code != 0:
					reason = "Error"
				}
				restart := tp.restarts(c, e.code)
				tp.mu.Lock()
				// with a new image it starts whatever the policy says
				restart = restart || c.renewed() && tp.down == nil
				all := again == nil && tp.down == nil && c.restartsAll(e.code)
				renew := c.renew || c.renamed()
				c.pending = false
				ran := time.Duration(0)
				if e.msg == "" { // else it did not start, and runAt is of an earlier run
					ran = time.Since(c.runAt)
				}
				logs := c.logs
				tp.mu.Unlock()
				if e.msg == "" {
					msg = c.terminationMessage(e.code, e.log, logs)
				}
				if all {
					again = tp.restartAll(v, c)
				}
				if again != nil && c.kind != ctrEphemeral {
					restart, renew = true, false
				}
				tp.setTerminated(c, e.code, reason, msg, restart)
				tp.mu.Lock()
				down, done := tp.down != nil, tp.settle()
				tp.mu.Unlock()
				tp.n.mu.Lock()
				tp.n.retryResizes()
				tp.n.mu.Unlock()
				tp.mu.Lock()
				other, idle := tp.needsVM(), tp.idle()
				tp.mu.Unlock()
				if down {
					break // shutdown ends the VM
				}
				if again != nil {
					if again.ended(tp, v) {
						again, next = nil, 0
						if other {
							return driveAgain, nil
						}
						if len(inits) > 0 {
							tp.startCtr(v, inits[0])
						} else {
							tp.startFrom(v, nil)
						}
					}
					break
				}
				if c.kind == ctrRegular && c.hasPostStart() {
					tp.startFrom(v, c) // its hook did not get that far
				}
				switch {
				case c.kind == ctrInit && !c.sidecar && e.code != 0 && !restart:
					// the pod cannot initialize
					tp.mu.Lock()
					tp.phase = corev1.PodFailed
					tp.mu.Unlock()
					tp.update()
					return driveDone, nil
				case other && !done:
					// the pod goes on with its new memory
					if idle {
						return driveAgain, nil
					}
					continue
				case c.kind == ctrInit && !c.sidecar && e.code == 0:
					advance(c)
				}
				if restart && renew {
					tp.startCtr(v, c)
				} else if restart {
					tp.restartLater(v, c, ran)
				} else if c.kind == ctrRegular && done {
					if !tp.sidecarsUp() {
						return driveDone, nil
					}
					go func() {
						tp.shutdown(podGrace(tp.pod))
						tp.post(podEvent{kind: "down", gen: v.gen, i: -1})
					}()
				}
			case "down":
				return driveDone, nil
			case "restart":
				tp.mu.Lock()
				ok := !c.done && !c.pending && !c.held && !c.up && tp.down == nil && c.run == e.run
				tp.mu.Unlock()
				if ok {
					tp.startCtr(v, c)
				}
			case "probe":
				tp.probed(v, c, e, advance)
			case "config":
				tp.configFailed(v, c, e.msg)
			case "add":
				tp.mu.Lock()
				tp.newRun(c)
				tp.mu.Unlock()
				tp.addToVM(v, c)
			case "error":
				if e.pull {
					err := errors.New(e.msg)
					if e.never {
						err = errNeverPull{err}
					}
					if vol := tp.imageVolAt(e.i); vol != nil {
						tp.imageVolFailed(vol, err)
						return driveRetry, func() { tp.imageVolBackOff(vol, err) }
					}
					if c == nil {
						break // of an image that changed meanwhile
					}
					tp.pullFailed(c, err)
					if !c.late {
						return driveRetry, func() { tp.pullBackOff(c, err) }
					}
					tp.addLater(v, c, err)
					break
				}
				if e.volume != "" {
					tp.event(corev1.EventTypeWarning, "FailedMount", fmt.Sprintf("MountVolume.SetUp failed for volume %q : %s", e.volume, e.msg))
					return driveRetry, nil
				}
				if c != nil && c.kind == ctrEphemeral {
					tp.setTerminated(c, 128, "StartError", e.msg, false)
					break
				}
				// the VM failed: its containers ended
				retry := false
				for _, c := range tp.ctrs {
					tp.mu.Lock()
					skip := c.done || c.kind == ctrEphemeral || !c.up && !c.pending
					tp.mu.Unlock()
					if skip {
						continue
					}
					tp.writeLog(c, "error: "+e.msg+"\n")
					restart := tp.restarts(c, 128)
					retry = retry || restart
					tp.setTerminated(c, 128, "Error", e.msg, restart)
				}
				if !retry {
					return driveDone, nil
				}
				return driveRetry, nil
			}
		}
	}
}

// endDebug ends the containers of kubectl debug: they do not come back with a
// new sandbox.
func (tp *tabPod) endDebug() {
	for _, c := range tp.ctrs {
		tp.mu.Lock()
		up := c.kind == ctrEphemeral && c.up
		tp.mu.Unlock()
		if up {
			tp.setTerminated(c, 137, "Error", "", false)
		}
	}
}

// startFrom starts the containers after c (all of them without c), as the
// kubelet does: one after the other, so a container with a postStart hook
// holds back the ones behind it.
func (tp *tabPod) startFrom(v *vmPod, c *tabCtr) {
	found := c == nil
	for _, n := range tp.ctrs {
		switch {
		case n == c:
			found = true
		case !found || n.kind != ctrRegular || n.done:
		default:
			tp.mu.Lock()
			started := n.gen == v.gen
			tp.mu.Unlock()
			if started {
				return // it was c again, after a restart
			}
			tp.startCtr(v, n)
			if n.hasPostStart() {
				return
			}
		}
	}
}

// pass goes on with the containers behind c, which cannot start now: the
// kubelet does not wait for it.
func (tp *tabPod) pass(v *vmPod, c *tabCtr) {
	if c.kind == ctrRegular && c.hasPostStart() {
		tp.startFrom(v, c)
	}
}

// startCtr starts c in the VM.
func (tp *tabPod) startCtr(v *vmPod, c *tabCtr) {
	tp.mu.Lock()
	if tp.down != nil {
		tp.mu.Unlock()
		return
	}
	c.gen = v.gen
	if c.renamed() { // or not in the VM yet
		tp.mu.Unlock()
		tp.addImage(v, c)
		return
	}
	if c.needsImageUser() && c.imageUser == nil {
		c.held = true
		tp.mu.Unlock()
		return
	}
	if err := c.verifyNonRoot(ptr.Deref(c.imageUser, "")); err != nil {
		tp.mu.Unlock()
		c.event(corev1.EventTypeWarning, "Failed", "Error: "+err.Error())
		tp.setWaiting(c, "CreateContainerConfigError", err.Error())
		tp.pass(v, c)
		return
	}
	tp.newRun(c)
	c.pending = true
	told := c.told
	c.told = false
	tp.mu.Unlock()
	// what the kubelet says when it creates a container again
	if c.status.RestartCount > 0 && !told {
		c.event(corev1.EventTypeNormal, "Pulled", fmt.Sprintf("Container image %q already present on machine and can be accessed by the pod", c.spec.Image))
		c.event(corev1.EventTypeNormal, "Created", "Created container: "+c.spec.Name)
	}
	v.command("start " + strconv.Itoa(c.index))
}

// restartLater starts c again after its back-off, as CrashLoopBackOff.
func (tp *tabPod) restartLater(v *vmPod, c *tabCtr, ran time.Duration) {
	tp.mu.Lock()
	// The first restart comes at once, as with the kubelet. It forgets the
	// back-off of a container that ran for 10 minutes.
	if c.backoff == 0 || ran > 10*time.Minute {
		c.backoff = backoffStart
		tp.mu.Unlock()
		tp.startCtr(v, c)
		return
	}
	d := c.backoff
	c.backoff = min(c.backoff*2, backoffMax)
	run := c.run
	tp.mu.Unlock()
	tp.crashLoop(c, d)
	time.AfterFunc(d, func() { tp.post(podEvent{kind: "restart", gen: v.gen, ctr: c, run: run, i: -1}) })
}

// sidecarsUp tells whether a sidecar runs.
func (tp *tabPod) sidecarsUp() bool {
	tp.mu.Lock()
	defer tp.mu.Unlock()
	return slices.ContainsFunc(tp.ctrs, func(c *tabCtr) bool { return c.sidecar && c.up })
}

// debug adds the ephemeral containers of kubectl debug that are new in pod.
func (tp *tabPod) debug(pod *corev1.Pod) {
	tp.mu.Lock()
	var added []*tabCtr
	for _, e := range pod.Spec.EphemeralContainers {
		if tp.container(e.Name) == nil {
			added = append(added, tp.addEphemeral(e))
		}
	}
	tp.pod.Spec.EphemeralContainers = pod.Spec.EphemeralContainers
	tp.mu.Unlock()
	for _, c := range added {
		if !tp.invalidImage(c) {
			tp.post(podEvent{kind: "add", ctr: c})
		}
	}
	if len(added) > 0 {
		go tp.update()
	}
}

// dial opens a TCP connection to port of the pod, through the network card
// of the VM. It comes from the gateway of the pod.
func (v *vmPod) dial(port int32) (net.Conn, error) { return v.dialAddr(v.tp.ip, port) }

// dialAddr connects to port on an address of the pod: its own, or 127.0.0.1.
func (v *vmPod) dialAddr(ip string, port int32) (net.Conn, error) {
	if v.h.Type() != js.TypeObject {
		return nil, errors.New("the container is not running")
	}
	c := newVMConn(&net.TCPAddr{IP: net.ParseIP(v.tp.gateway())}, &net.TCPAddr{IP: net.ParseIP(ip), Port: int(port)})
	onConnect, onData, onEnd, onClose := c.callbacks()
	c.h = v.h.Call("connect", int(port), onConnect, onData, onEnd, onClose, true, ip)
	select {
	case ok := <-c.connected:
		if !ok {
			c.Close()
			return nil, fmt.Errorf("dial tcp %s:%d: connect: connection refused", ip, port)
		}
	case <-time.After(10 * time.Second):
		c.Close()
		return nil, fmt.Errorf("dial tcp %s:%d: i/o timeout", ip, port)
	}
	return c, nil
}

// outbound answers the first packet of a TCP connection, a UDP flow or a
// ping that the pod sent to ip:port in the cluster network (podworker.ts holds
// it). Another VM gets it and what follows straight from this one. A TCP
// connection to anything else ends here: it reaches the destination first and
// then accepts the SYN. Without a destination the pod gets a reset or an ICMP
// error, as from a host where nothing listens or a router without a route.
func (v *vmPod) outbound(id int, proto corev1.Protocol, ip string, port int, via string) {
	if proto == corev1.ProtocolUDP {
		v.udp.Store(true)
	}
	ctx, cancel := context.WithTimeout(v.tp.ctx, 10*time.Second)
	defer cancel()
	accept := func() net.Conn {
		c := newVMConn(&net.TCPAddr{IP: net.ParseIP(ip), Port: port}, &net.TCPAddr{IP: net.ParseIP(v.tp.ip)})
		_, onData, onEnd, onClose := c.callbacks()
		c.h = v.h.Call("accept", id, onData, onEnd, onClose, true)
		return c
	}
	if proto == corev1.ProtocolTCP && ip == clusterDNSIP && port == 53 {
		// the queries over UDP go to resolve
		if !dnsAllowed(ctx, proto, v.tp.ip) {
			v.h.Call("drop", id)
			return
		}
		serveDNS(accept(), func(q []byte) []byte { return clusterDNS(v.tp.namespace, q, v.upstream(true)) })
		return
	}
	if v.internet().Truthy() && !inCluster(ip) {
		// the policies see the real address
		if err := checkPolicy(ctx, proto, v.tp.ip, ip, port); err != nil {
			answerFlow(v.h, id, hop{}, err)
			return
		}
		v.h.Call("outside", id)
		return
	}
	to, err := route(ctx, proto, v.tp.ip, ip, port, via)
	if !answerFlow(v.h, id, to, err) {
		pipeTCP(accept(), to.conn)
	}
}

// answerFlow tells the peer h (ctab/links.ts) what route has decided about its
// flow id. It returns false for a connection that ends in Go (to.conn).
func answerFlow(h js.Value, id int, to hop, err error) bool {
	switch {
	case errors.Is(err, errDropped):
		// no answer: the pod sends the packet again, and that one is checked
		// again
		h.Call("drop", id)
	case err != nil:
		h.Call("refuse", id, errors.Is(err, errNoRoute))
	case to.vm != nil:
		h.Call("forward", id, to.vm.tp.ip, to.port, to.vm.h)
	case to.node != nil && !to.node.known():
		h.Call("drop", id) // the next packet asks again
	case to.node != nil:
		h.Call("forward", id, to.ip, to.port, to.node.h)
	case to.answer:
		h.Call("answer", id)
	default:
		return false
	}
	return true
}

// resolve answers a DNS query of the pod (clusternet.go).
func (v *vmPod) resolve(query []byte, reply js.Value) {
	ctx, cancel := context.WithTimeout(v.tp.ctx, 5*time.Second)
	defer cancel()
	if !dnsAllowed(ctx, corev1.ProtocolUDP, v.tp.ip) {
		reply.Invoke(js.Null()) // dropped by a NetworkPolicy
		return
	}
	answer := clusterDNS(v.tp.namespace, query, v.upstream(false))
	if answer == nil {
		reply.Invoke(js.Null())
	} else {
		arr := js.Global().Get("Uint8Array").New(len(answer))
		js.CopyBytesToJS(arr, answer)
		reply.Invoke(arr)
	}
}
