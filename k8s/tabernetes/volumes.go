package main

import (
	"context"
	"fmt"
	"maps"
	"os"
	"slices"
	"sync"
	"syscall/js"
	"time"

	corev1 "k8s.io/api/core/v1"
	"k8s.io/client-go/informers"
	"k8s.io/client-go/tools/cache"
	podutil "k8s.io/kubernetes/pkg/api/v1/pod"
)

// The files of a running pod follow the cluster, as with the kubelet: a
// changed ConfigMap or Secret, a new label or annotation in the downward API,
// and a new token of the service account before the old one ends. The page
// hands the new files to init, which puts them in place at once, like the
// AtomicWriter of the kubelet (updateVolume in ctab/podworker.ts). A mount
// with a subPath and the environment keep the old values, as on a node.
//
// The kubelet looks at a pod about once a minute; here it takes a moment.

// rootCA is in the token volume of every pod, and does not change.
const rootCA = "kube-root-ca.crt"

// podToken is a token of the service account of a pod.
type podToken struct {
	token string
	renew time.Time
}

// reads tells whether a volume of the pod has the files of a ConfigMap or
// Secret; without a name, of any beside the CA of the cluster.
func (tp *tabPod) reads(secret bool, name string) bool {
	is := func(s bool, n string) bool { return n == name && s == secret || name == "" && n != rootCA }
	for _, v := range tp.pod.Spec.Volumes {
		switch {
		case v.ConfigMap != nil && is(false, v.ConfigMap.Name), v.Secret != nil && is(true, v.Secret.SecretName):
			return true
		case v.Projected != nil:
			for _, s := range v.Projected.Sources {
				if s.ConfigMap != nil && is(false, s.ConfigMap.Name) || s.Secret != nil && is(true, s.Secret.Name) {
					return true
				}
			}
		}
	}
	return false
}

// refreshSoon has keepVolumes look at the volumes again.
func (tp *tabPod) refreshSoon() {
	select {
	case tp.refresh <- struct{}{}:
	default:
	}
}

// relabel takes over the labels and annotations of the pod, for the downward API.
func (tp *tabPod) relabel(pod *corev1.Pod) {
	if maps.Equal(tp.pod.Labels, pod.Labels) && maps.Equal(tp.pod.Annotations, pod.Annotations) {
		return
	}
	tp.pod.Labels, tp.pod.Annotations = pod.Labels, pod.Annotations
	tp.refreshSoon()
}

// names tells whether any part of the pod names the ConfigMap or Secret.
func (tp *tabPod) names(secret bool, name string) (found bool) {
	visit := podutil.VisitPodConfigmapNames
	if secret {
		visit = podutil.VisitPodSecretNames
	}
	// its result leaves out what it found in the containers
	visit(tp.pod, func(n string) bool { found = found || n == name; return !found })
	return found
}

// configSoon has the parts of the pod that wait for their config try again now.
func (tp *tabPod) configSoon(v *vmPod) {
	select {
	case tp.configs <- struct{}{}: // resolveConfig
	default:
	}
	tp.mu.Lock()
	defer tp.mu.Unlock()
	for _, c := range tp.ctrs {
		if c.configErr != "" { // configFailed
			tp.post(podEvent{kind: "restart", gen: v.gen, ctr: c, run: c.run, i: -1})
		}
	}
}

// watchConfigs starts the informers of the ConfigMaps and Secrets of the
// cluster, once a pod has files of one or waits for one. They keep no data.
var watchConfigs = sync.OnceFunc(func() {
	_, cs, err := podNetClient()
	if err != nil {
		fmt.Fprintln(os.Stderr, "tab node: watching the ConfigMaps and Secrets:", err)
		return
	}
	f := informers.NewSharedInformerFactoryWithOptions(cs, 0, informers.WithTransform(func(o any) (any, error) {
		switch o := o.(type) {
		case *corev1.ConfigMap:
			o.Data, o.BinaryData, o.ManagedFields = nil, nil, nil
		case *corev1.Secret:
			o.Data, o.ManagedFields = nil, nil
		}
		return o, nil
	}))
	for secret, i := range map[bool]cache.SharedIndexInformer{false: f.Core().V1().ConfigMaps().Informer(), true: f.Core().V1().Secrets().Informer()} {
		changed := func(o any) {
			key, _ := cache.DeletionHandlingMetaNamespaceKeyFunc(o)
			if ns, name, err := cache.SplitMetaNamespaceKey(key); err == nil {
				refreshReaders(secret, ns, name)
			}
		}
		i.AddEventHandler(cache.ResourceEventHandlerFuncs{
			AddFunc:    changed, // also the ones that changed before the watch began
			UpdateFunc: func(_, o any) { changed(o) },
			DeleteFunc: changed,
		})
	}
	f.Start(make(chan struct{}))
})

func refreshReaders(secret bool, ns, name string) {
	vmsMu.Lock()
	defer vmsMu.Unlock()
	for v := range vms {
		if v.tp.namespace != ns || !v.tp.names(secret, name) {
			continue
		}
		v.tp.configSoon(v)
		if name != rootCA && v.tp.reads(secret, name) {
			v.tp.refreshSoon()
		}
	}
}

// keepVolumes keeps the files in the VM up to date until it ends. It begins
// a moment after the pod started, like the cluster network (callbacks).
func (tp *tabPod) keepVolumes(v *vmPod) {
	if !tp.sleep(2 * time.Second) {
		return
	}
	if tp.reads(false, "") {
		watchConfigs()
	}
	last := map[string]string{} // the error of a volume
	for {
		var renew <-chan time.Time
		if t := tp.nextToken(); !t.IsZero() {
			renew = time.After(max(time.Until(t), time.Second))
		}
		var certs <-chan time.Time
		if tp.hasCerts() {
			certs = time.After(certsRefresh)
		}
		select {
		case <-v.gone:
			return
		case <-renew:
		case <-certs:
		case <-tp.refresh:
			// kubectl apply of several objects is one change
			if !tp.sleep(100 * time.Millisecond) {
				return
			}
		}
		tp.updateVolumes(v, last)
	}
}

func (tp *tabPod) updateVolumes(v *vmPod, last map[string]string) {
	for _, vol := range tp.pod.Spec.Volumes {
		tp.mu.Lock()
		old, ok := tp.files[vol.Name]
		tp.mu.Unlock()
		if !ok {
			continue
		}
		now, err := tp.volume(tp.ctx, vol, v.gen)
		if tp.ctx.Err() != nil || v.stopped {
			return
		}
		if err != nil {
			// the pod keeps its files
			msg := fmt.Sprintf("MountVolume.SetUp failed for volume %q : %v", vol.Name, err)
			if msg != last[vol.Name] {
				tp.event(corev1.EventTypeWarning, "FailedMount", msg)
			}
			last[vol.Name] = msg
			continue
		}
		delete(last, vol.Name)
		if slices.EqualFunc(old, now.files, vmFile.equal) {
			continue
		}
		tp.mu.Lock()
		tp.files[vol.Name] = now.files
		tp.mu.Unlock()
		v.update(vol.Name, now)
	}
}

// update replaces the files of a volume in the VM.
func (v *vmPod) update(name string, vol vmVolume) { v.h.Call("update", name, js.ValueOf(vol.js())) }

// js is the volume for the page (volumeSpecs in ctab/podworker.ts).
func (v vmVolume) js() map[string]any {
	bytesJS := func(b []byte) js.Value {
		data := js.Global().Get("Uint8Array").New(len(b))
		js.CopyBytesToJS(data, b)
		return data
	}
	m := map[string]any{"medium": v.medium}
	if h := v.host; h != nil {
		host := map[string]any{"link": h.link, "dir": h.dir}
		if h.file != nil {
			host["file"] = bytesJS(h.file)
		}
		m["host"] = host
	}
	if v.image {
		m["image"] = true
	}
	if v.pv != "" {
		m["pv"] = v.pv
	}
	if v.sizeLimit > 0 {
		m["sizeLimit"] = v.sizeLimit
	}
	if v.fsGroup != nil {
		m["fsGroup"] = int(*v.fsGroup)
	}
	if v.files != nil {
		files := make([]any, len(v.files))
		for i, f := range v.files {
			files[i] = map[string]any{"path": f.path, "mode": int(f.mode), "uid": int(f.uid), "data": bytesJS(f.data)}
		}
		m["files"] = files
		dirs := make([]any, len(v.dirs))
		for i, d := range v.dirs {
			dirs[i] = d
		}
		m["dirs"] = dirs
	}
	return m
}

// token returns the token for key, and asks for a new one with get when
// there is none or it is old: after 80 % of its time, at most a day (the
// token manager of the kubelet).
func (tp *tabPod) token(ctx context.Context, key string, get func(context.Context) (string, time.Time, error)) (string, error) {
	tp.mu.Lock()
	t, ok := tp.tokens[key]
	tp.mu.Unlock()
	if ok && time.Now().Before(t.renew) {
		return t.token, nil
	}
	now := time.Now()
	token, expires, err := get(ctx)
	if err != nil && !ok {
		return "", err
	}
	if err != nil {
		token, expires = t.token, now.Add(10*time.Second) // the old one still works for a while
	}
	tp.mu.Lock()
	if tp.tokens == nil {
		tp.tokens = map[string]podToken{}
	}
	tp.tokens[key] = podToken{token, now.Add(min(expires.Sub(now)*8/10, 24*time.Hour))}
	tp.mu.Unlock()
	return token, nil
}

// nextToken is when the first token gets old.
func (tp *tabPod) nextToken() (first time.Time) {
	tp.mu.Lock()
	defer tp.mu.Unlock()
	for _, t := range tp.tokens {
		if first.IsZero() || t.renew.Before(first) {
			first = t.renew
		}
	}
	return first
}
