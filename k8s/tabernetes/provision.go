package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"slices"
	"strings"
	"sync"
	"syscall/js"
	"time"

	corev1 "k8s.io/api/core/v1"
	storagev1 "k8s.io/api/storage/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/informers"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/tools/cache"
	"k8s.io/client-go/tools/clientcmd"
	"k8s.io/client-go/util/workqueue"
	"k8s.io/component-helpers/storage/ephemeral"
)

// Persistent volumes in the browser. The StorageClass standard
// (addons/storage.yaml, the default class) belongs to this provisioner. It
// works like an external provisioner of a CSI driver or the local-path
// provisioner of kind: once the scheduler chose a node for the first pod of
// a claim (WaitForFirstConsumer), it creates a PersistentVolume of the type
// csi, and the PV controller of kube-controller-manager binds the two. A
// released volume of the reclaim policy Delete goes, with its data.
//
// The data is in the origin private file system (OPFS) of the browser,
// in tabernetes/volumes/<PV name>, so every tab of this browser has it and it
// survives a reload. The PV has a node affinity to the nodes that can reach it: the
// tabs (the role browser, but not a browser elsewhere, join --remote, which has the role
// too: guestLabel), and the nodes of join --here (volumeLabel). The pod worker loads the files at the
// start and writes back what changed every few seconds and when the pod
// stops (ctab/podworker.ts). On a node of join --here, the kubelet mounts the volume with the CSI driver
// of the agent (node/agent/csi.go). No attacher: the browser lets only one of them open a volume.

const (
	provisionerName = "tabernetes.dev/opfs"
	csiDriverName   = "opfs.tabernetes.dev" // addons/storage.yaml and node/agent/csi.go
	// The kubelet gives a node this label when the driver runs on it (csiTopology in csi.go).
	volumeLabel = "topology.opfs.tabernetes.dev/tab"
	// annotations of the PV controller and the scheduler
	annProvisioner   = "volume.kubernetes.io/storage-provisioner"
	annSelectedNode  = "volume.kubernetes.io/selected-node"
	annProvisionedBy = "pv.kubernetes.io/provisioned-by"
)

type provisioner struct {
	cs      kubernetes.Interface
	classes cache.Indexer
	claims  cache.Indexer
	pvs     cache.Indexer
	queue   workqueue.TypedRateLimitingInterface[string]
}

// runProvisioner runs the provisioner of the class standard.
func runProvisioner(ctx context.Context) error {
	cfg, err := clientcmd.BuildConfigFromFlags("", p("admin.kubeconfig"))
	if err != nil {
		return err
	}
	cfg.UserAgent = "tabernetes/provisioner"
	cs, err := kubernetes.NewForConfig(cfg)
	if err != nil {
		return err
	}
	f := informers.NewSharedInformerFactory(cs, 0)
	sc := f.Storage().V1().StorageClasses().Informer()
	ci := f.Core().V1().PersistentVolumeClaims().Informer()
	pi := f.Core().V1().PersistentVolumes().Informer()
	pr := &provisioner{cs: cs, classes: sc.GetIndexer(), claims: ci.GetIndexer(), pvs: pi.GetIndexer(),
		queue: workqueue.NewTypedRateLimitingQueue(workqueue.DefaultTypedControllerRateLimiter[string]())}
	add := func(prefix string) cache.ResourceEventHandlerFuncs {
		key := func(o any) {
			if k, err := cache.DeletionHandlingMetaNamespaceKeyFunc(o); err == nil {
				pr.queue.Add(prefix + k)
			}
		}
		return cache.ResourceEventHandlerFuncs{AddFunc: key, UpdateFunc: func(_, o any) { key(o) }}
	}
	if _, err := ci.AddEventHandler(add("pvc/")); err != nil {
		return err
	}
	if _, err := pi.AddEventHandler(add("pv/")); err != nil {
		return err
	}
	// a claim that came before its class waits for it
	requeue := func(any) {
		for _, k := range pr.claims.ListKeys() {
			pr.queue.Add("pvc/" + k)
		}
	}
	if _, err := sc.AddEventHandler(cache.ResourceEventHandlerFuncs{AddFunc: requeue, UpdateFunc: func(_, o any) { requeue(o) }}); err != nil {
		return err
	}
	f.Start(ctx.Done())
	if !cache.WaitForCacheSync(ctx.Done(), sc.HasSynced, ci.HasSynced, pi.HasSynced) {
		return ctx.Err()
	}
	go func() {
		<-ctx.Done()
		pr.queue.ShutDown()
	}()
	go pr.sweep(ctx)
	for {
		k, quit := pr.queue.Get()
		if quit {
			return nil
		}
		var err error
		if name, ok := strings.CutPrefix(k, "pvc/"); ok {
			err = pr.syncClaim(ctx, name)
		} else if name, ok := strings.CutPrefix(k, "pv/"); ok {
			err = pr.syncVolume(ctx, name)
		}
		if err != nil {
			fmt.Fprintln(os.Stderr, "tabernetes: provisioner:", k+":", err)
			pr.queue.AddRateLimited(k)
		} else {
			pr.queue.Forget(k)
		}
		pr.queue.Done(k)
	}
}

// syncClaim creates the volume of a claim that waits for this provisioner.
func (pr *provisioner) syncClaim(ctx context.Context, key string) error {
	o, ok, _ := pr.claims.GetByKey(key)
	if !ok {
		return nil
	}
	pvc := o.(*corev1.PersistentVolumeClaim)
	if pvc.Spec.VolumeName != "" || pvc.Annotations[annProvisioner] != provisionerName || pvc.DeletionTimestamp != nil {
		return nil
	}
	class := ptrOr(pvc.Spec.StorageClassName, "")
	co, ok, _ := pr.classes.GetByKey(class)
	if !ok {
		return nil
	}
	sc := co.(*storagev1.StorageClass)
	if sc.VolumeBindingMode != nil && *sc.VolumeBindingMode == storagev1.VolumeBindingWaitForFirstConsumer && pvc.Annotations[annSelectedNode] == "" {
		return nil // the scheduler sets the node when a pod uses the claim
	}
	if pvc.Spec.VolumeMode != nil && *pvc.Spec.VolumeMode == corev1.PersistentVolumeBlock {
		return pr.event(ctx, pvc, "ProvisioningFailed", fmt.Sprintf("failed to provision volume with StorageClass %q: the tab node has file system volumes only", class))
	}
	pv := newVolume(pvc, sc)
	if _, err := pr.cs.CoreV1().PersistentVolumes().Create(ctx, pv, metav1.CreateOptions{}); err != nil && !apierrors.IsAlreadyExists(err) {
		return err
	}
	return pr.event(ctx, pvc, "ProvisioningSucceeded", fmt.Sprintf("Successfully provisioned volume %s", pv.Name))
}

// newVolume is the PV of a claim, named like the ones of external
// provisioners.
func newVolume(pvc *corev1.PersistentVolumeClaim, sc *storagev1.StorageClass) *corev1.PersistentVolume {
	name := "pvc-" + string(pvc.UID)
	reclaim := corev1.PersistentVolumeReclaimDelete
	if sc.ReclaimPolicy != nil {
		reclaim = *sc.ReclaimPolicy
	}
	return &corev1.PersistentVolume{
		ObjectMeta: metav1.ObjectMeta{Name: name, Annotations: map[string]string{annProvisionedBy: provisionerName}},
		Spec: corev1.PersistentVolumeSpec{
			Capacity:                      corev1.ResourceList{corev1.ResourceStorage: pvc.Spec.Resources.Requests[corev1.ResourceStorage]},
			AccessModes:                   pvc.Spec.AccessModes,
			PersistentVolumeReclaimPolicy: reclaim,
			StorageClassName:              sc.Name,
			MountOptions:                  sc.MountOptions,
			VolumeMode:                    pvc.Spec.VolumeMode,
			ClaimRef: &corev1.ObjectReference{
				Kind: "PersistentVolumeClaim", APIVersion: "v1",
				Namespace: pvc.Namespace, Name: pvc.Name, UID: pvc.UID, ResourceVersion: pvc.ResourceVersion,
			},
			PersistentVolumeSource: volumeSource(name),
			NodeAffinity:           volumeAffinity(),
		},
	}
}

func volumeSource(name string) corev1.PersistentVolumeSource {
	return corev1.PersistentVolumeSource{CSI: &corev1.CSIPersistentVolumeSource{Driver: csiDriverName, VolumeHandle: name}}
}

// volumeAffinity selects the nodes that have the OPFS of this browser.
func volumeAffinity() *corev1.VolumeNodeAffinity {
	return &corev1.VolumeNodeAffinity{Required: &corev1.NodeSelector{NodeSelectorTerms: []corev1.NodeSelectorTerm{
		{MatchExpressions: []corev1.NodeSelectorRequirement{
			{Key: roleBrowser, Operator: corev1.NodeSelectorOpExists},
			{Key: guestLabel, Operator: corev1.NodeSelectorOpDoesNotExist},
		}},
		{MatchExpressions: []corev1.NodeSelectorRequirement{{Key: volumeLabel, Operator: corev1.NodeSelectorOpExists}}},
	}}}
}

// volumeName is the directory of the volume. A PV that somebody makes for the data of an
// older one (reclaim policy Retain) has another name than its volume.
func volumeName(pv *corev1.PersistentVolume) string {
	if csi := pv.Spec.CSI; csi != nil && csi.Driver == csiDriverName {
		return csi.VolumeHandle
	}
	return pv.Name
}

// currentVolume gives a stored volume of an older build the source and the node
// affinity of this one, because the API lets neither change. Up to v2.2.0 a tab had
// the label kubernetes.io/os=browser and the volumes selected it. Until the nodes of
// join --here got volumes, the source was local, for which the kubelet needs a directory.
func currentVolume(key string, v []byte) []byte {
	if !strings.HasPrefix(key, "/registry/persistentvolumes/") || !bytes.HasPrefix(v, protoMagic) {
		return v
	}
	// runtime.Unknown: raw (2) is the object
	out := withField(v[len(protoMagic):], 2, func(raw []byte) []byte {
		var pv corev1.PersistentVolume
		if pv.Unmarshal(raw) != nil || pv.Annotations[annProvisionedBy] != provisionerName {
			return raw
		}
		pv.Spec.NodeAffinity = volumeAffinity()
		pv.Spec.PersistentVolumeSource = volumeSource(volumeName(&pv))
		b, err := pv.Marshal()
		if err != nil {
			return raw
		}
		return b
	})
	if out == nil {
		return v
	}
	return append(append([]byte{}, protoMagic...), out...)
}

// syncVolume deletes a released volume of this provisioner with the
// reclaim policy Delete, and its data.
func (pr *provisioner) syncVolume(ctx context.Context, name string) error {
	o, ok, _ := pr.pvs.GetByKey(name)
	if !ok {
		return nil
	}
	pv := o.(*corev1.PersistentVolume)
	if pv.Annotations[annProvisionedBy] != provisionerName || pv.Spec.PersistentVolumeReclaimPolicy != corev1.PersistentVolumeReclaimDelete ||
		pv.Status.Phase != corev1.VolumeReleased || pv.DeletionTimestamp != nil {
		return nil
	}
	pvs, err := pr.cs.CoreV1().PersistentVolumes().List(ctx, metav1.ListOptions{})
	if err != nil {
		return err
	}
	// the data stays while another PV has it (volumeName)
	if !slices.ContainsFunc(pvs.Items, func(o corev1.PersistentVolume) bool { return o.Name != pv.Name && volumeName(&o) == volumeName(pv) }) {
		if volumeInUse(volumeName(pv)) {
			return fmt.Errorf("volume %s is still in use by a pod", pv.Name)
		}
		if err := removeVolumeData(ctx, volumeName(pv), true); err != nil {
			return fmt.Errorf("deleting the data of %s: %w", pv.Name, err)
		}
	}
	err = pr.cs.CoreV1().PersistentVolumes().Delete(ctx, pv.Name, metav1.DeleteOptions{})
	if apierrors.IsNotFound(err) {
		return nil
	}
	return err
}

func (pr *provisioner) event(ctx context.Context, pvc *corev1.PersistentVolumeClaim, reason, msg string) error {
	typ := corev1.EventTypeNormal
	if reason == "ProvisioningFailed" {
		typ = corev1.EventTypeWarning
	}
	now := metav1.NewTime(time.Now())
	_, err := pr.cs.CoreV1().Events(pvc.Namespace).Create(ctx, &corev1.Event{
		ObjectMeta:     metav1.ObjectMeta{GenerateName: pvc.Name + ".", Namespace: pvc.Namespace},
		InvolvedObject: corev1.ObjectReference{Kind: "PersistentVolumeClaim", APIVersion: "v1", Namespace: pvc.Namespace, Name: pvc.Name, UID: pvc.UID, ResourceVersion: pvc.ResourceVersion},
		Reason:         reason,
		Message:        msg,
		Type:           typ,
		Source:         corev1.EventSource{Component: provisionerName + "_tabernetes"},
		FirstTimestamp: now, LastTimestamp: now, Count: 1,
	}, metav1.CreateOptions{})
	return err
}

// removeVolumeData deletes tabernetes/volumes/<name> from the OPFS. claimGone: also if a node has it open.
func removeVolumeData(ctx context.Context, name string, claimGone bool) error {
	f := js.Global().Get("tabernetesRemoveVolume")
	if f.Type() != js.TypeFunction {
		return nil // no OPFS here: nothing was kept
	}
	done := make(chan error, 1)
	var ok, fail js.Func
	end := func(err error) {
		done <- err
		ok.Release()
		fail.Release()
	}
	ok = js.FuncOf(func(js.Value, []js.Value) any { end(nil); return nil })
	fail = js.FuncOf(func(_ js.Value, a []js.Value) any {
		end(jsError(a))
		return nil
	})
	f.Invoke(name, claimGone).Call("then", ok, fail)
	select {
	case err := <-done:
		return err
	case <-ctx.Done():
		return ctx.Err()
	}
}

// The volumes that pods of the tab nodes use: a pod worker holds the data of
// a volume while it runs, so two pods at once would overwrite each other.
type volumeUser struct {
	tp    *tabPod
	gen   int           // the run of the sandbox (vmPod.gen)
	freed chan struct{} // closed by releaseVolumes
}

// volumeBusy is the error for a volume that another sandbox has.
type volumeBusy struct {
	msg   string
	freed <-chan struct{}
}

func (e *volumeBusy) Error() string { return e.msg }

var (
	volumeUsersMu sync.Mutex
	volumeUsers   = map[string]volumeUser{} // volumeName -> pod
)

// volumeInUse tells whether a pod of a tab node uses the volume.
func volumeInUse(pv string) bool {
	volumeUsersMu.Lock()
	defer volumeUsersMu.Unlock()
	return volumeUsers[pv].tp != nil
}

// releaseVolumes ends the use of the volumes of a sandbox of tp, once its
// worker wrote them back.
func (tp *tabPod) releaseVolumes(gen int) {
	volumeUsersMu.Lock()
	defer volumeUsersMu.Unlock()
	for pv, u := range volumeUsers {
		if u.tp == tp && u.gen == gen {
			close(u.freed)
			delete(volumeUsers, pv)
		}
	}
}

// claimVolume returns the volume (volumeName) of the claim name of the pod, once it is bound
// to a volume of this provisioner, or to one that names a directory of the
// node, and takes it for the pod. own is for the claim of an ephemeral volume.
func (tp *tabPod) claimVolume(ctx context.Context, name string, own bool, gen int) (string, error) {
	_, cs, err := podNetClient()
	if err != nil {
		return "", err
	}
	pvc, err := cs.CoreV1().PersistentVolumeClaims(tp.namespace).Get(ctx, name, metav1.GetOptions{})
	if err != nil {
		return "", err
	}
	if own {
		if err := ephemeral.VolumeIsForPod(tp.pod, pvc); err != nil {
			return "", err
		}
	}
	if pvc.Spec.VolumeName == "" || pvc.Status.Phase != corev1.ClaimBound {
		return "", fmt.Errorf("PVC %s/%s is not bound", tp.namespace, name)
	}
	pv, err := cs.CoreV1().PersistentVolumes().Get(ctx, pvc.Spec.VolumeName, metav1.GetOptions{})
	if err != nil {
		return "", err
	}
	if pv.Annotations[annProvisionedBy] != provisionerName && pv.Spec.HostPath == nil && pv.Spec.Local == nil &&
		(pv.Spec.CSI == nil || pv.Spec.CSI.Driver != csiDriverName) {
		return "", fmt.Errorf("the tab node has only volumes of the StorageClass of %s and with a hostPath, not %s", provisionerName, pv.Name)
	}
	if err := tp.takeVolume(volumeName(pv), pv.Name, gen); err != nil {
		return "", err
	}
	return volumeName(pv), nil
}

// endVolumes lets the sandbox gen take no more volumes. It keeps the ones that it has until
// releaseVolumes.
func (tp *tabPod) endVolumes(gen int) {
	volumeUsersMu.Lock()
	defer volumeUsersMu.Unlock()
	tp.endedGen = max(tp.endedGen, gen)
}

// takeVolume makes the sandbox gen of tp the user of a volume, unless another one has it.
func (tp *tabPod) takeVolume(volume, pv string, gen int) error {
	volumeUsersMu.Lock()
	defer volumeUsersMu.Unlock()
	u, used := volumeUsers[volume]
	switch {
	case gen <= tp.endedGen:
		return errors.New("the sandbox of the pod ended") // nobody would release the volume
	case !used:
		volumeUsers[volume] = volumeUser{tp, gen, make(chan struct{})}
	case u.tp != tp:
		// the words of the attach/detach controller
		return &volumeBusy{fmt.Sprintf("Multi-Attach error for volume %q Volume is already used by pod(s) %s", pv, u.tp.name), u.freed}
	case u.gen != gen:
		return &volumeBusy{fmt.Sprintf("volume %q is still being written back by the last sandbox of the pod", pv), u.freed}
	}
	return nil
}

// volumeUnsaved gives the pods of a node of join --here that use the volume the event of
// a pod of a tab (unsaved in vm.go): the page could not save it, the kubelet there does not know.
func volumeUnsaved(ctx context.Context, node, volume, why string) error {
	_, cs, err := podNetClient()
	if err != nil {
		return err
	}
	pvs, err := cs.CoreV1().PersistentVolumes().List(ctx, metav1.ListOptions{})
	if err != nil {
		return err
	}
	for _, pv := range pvs.Items {
		if volumeName(&pv) != volume || pv.Spec.ClaimRef == nil {
			continue
		}
		pods, err := cs.CoreV1().Pods(pv.Spec.ClaimRef.Namespace).List(ctx, metav1.ListOptions{FieldSelector: "spec.nodeName=" + node})
		if err != nil {
			return err
		}
		for _, pod := range pods.Items {
			if !usesClaim(&pod, pv.Spec.ClaimRef.Name) {
				continue
			}
			now := metav1.Now()
			if _, err := cs.CoreV1().Events(pod.Namespace).Create(ctx, &corev1.Event{
				ObjectMeta:     metav1.ObjectMeta{GenerateName: pod.Name + ".", Namespace: pod.Namespace},
				InvolvedObject: corev1.ObjectReference{Kind: "Pod", APIVersion: "v1", Namespace: pod.Namespace, Name: pod.Name, UID: pod.UID, ResourceVersion: pod.ResourceVersion},
				Reason:         "VolumeSaveFailed",
				Message:        unsavedMessage(volume, why),
				Type:           corev1.EventTypeWarning,
				Source:         corev1.EventSource{Component: "tabernetes", Host: node},
				FirstTimestamp: now, LastTimestamp: now, Count: 1,
			}, metav1.CreateOptions{}); err != nil {
				return err
			}
		}
	}
	return nil
}

func unsavedMessage(volume, why string) string {
	return fmt.Sprintf("Unable to save volume %q in the storage of the browser: %s. Changes since the last save are lost if the pod ends", volume, why)
}

func usesClaim(pod *corev1.Pod, claim string) bool {
	for _, v := range pod.Spec.Volumes {
		if v.PersistentVolumeClaim != nil && v.PersistentVolumeClaim.ClaimName == claim ||
			v.Ephemeral != nil && ephemeral.VolumeClaimName(pod, &v) == claim {
			return true
		}
	}
	return false
}

// sweep deletes the data of volumes that have no PV anymore: a cluster that
// did not boot from its snapshot, or a delete that broke off.
// Only the control plane in the SharedWorker sweeps: it is the one cluster
// of the origin. Without it, every tab runs its own cluster on the same
// storage, and the volumes of the other tabs have no PV here.
func (pr *provisioner) sweep(ctx context.Context) {
	f := js.Global().Get("tabernetesVolumeNames")
	sw := js.Global().Get("SharedWorkerGlobalScope")
	if f.Type() != js.TypeFunction || sw.Type() != js.TypeFunction || !js.Global().InstanceOf(sw) {
		return
	}
	names := make(chan []string, 1)
	var then js.Func
	then = js.FuncOf(func(_ js.Value, a []js.Value) any {
		var l []string
		for i := 0; i < a[0].Length(); i++ {
			l = append(l, a[0].Index(i).String())
		}
		names <- l
		then.Release()
		return nil
	})
	f.Invoke().Call("then", then)
	var l []string
	select {
	case l = <-names:
	case <-ctx.Done():
		return
	}
	if len(l) == 0 {
		return
	}
	pvs, err := pr.cs.CoreV1().PersistentVolumes().List(ctx, metav1.ListOptions{})
	if err != nil {
		return
	}
	known := map[string]bool{}
	for i := range pvs.Items {
		known[volumeName(&pvs.Items[i])] = true
	}
	for _, name := range l {
		if known[name] || volumeInUse(name) {
			continue
		}
		if err := removeVolumeData(ctx, name, false); err != nil {
			fmt.Fprintln(os.Stderr, "tabernetes: provisioner: deleting the data of", name+":", err)
		}
	}
}
