package main

import (
	"context"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"time"

	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/resource"
	resourcehelper "k8s.io/component-helpers/resource"
	podutil "k8s.io/kubernetes/pkg/api/v1/pod"
	kubelettypes "k8s.io/kubernetes/pkg/kubelet/types"
)

// Nothing stops a container that writes more than its ephemeral-storage limit,
// or more into an emptyDir than its sizeLimit: as on a node, the kubelet looks
// every 10 seconds and evicts the pod. This is localStorageEviction of
// pkg/kubelet/eviction/eviction_manager.go, with its messages. A pod without
// such a limit is not looked at.

const (
	evictionPeriod = 10 * time.Second
	evictionGrace  = time.Second // immediateEvictionGracePeriodSeconds
	evictions      = "kubelet_evictions"
)

// diskUsage is what the pod wrote, in bytes.
type diskUsage struct {
	ctrs map[string]int64 // the root file system and the log of each container that runs
	vols map[string]int64 // the emptyDir volumes that are not in memory
}

// diskVolumes has the names of the emptyDir volumes that are not in memory.
func diskVolumes(pod *corev1.Pod) []string {
	names := []string{}
	for _, v := range pod.Spec.Volumes {
		if v.EmptyDir != nil && v.EmptyDir.Medium != corev1.StorageMediumMemory {
			names = append(names, v.Name)
		}
	}
	return names
}

// limitsStorage reports whether the pod can be evicted for what it writes.
func limitsStorage(pod *corev1.Pod) bool {
	if kubelettypes.IsCriticalPod(pod) {
		return false
	}
	for _, v := range pod.Spec.Volumes {
		if e := v.EmptyDir; e != nil && e.Medium != corev1.StorageMediumMemory && e.SizeLimit != nil && e.SizeLimit.Sign() == 1 {
			return true
		}
	}
	_, ok := resourcehelper.PodLimits(pod, resourcehelper.PodResourcesOptions{})[corev1.ResourceEphemeralStorage]
	return ok
}

// storageExceeded returns the signal and the message of the kubelet when the pod
// uses more than it may.
func storageExceeded(pod *corev1.Pod, use diskUsage) (signal, message string) {
	over := func(limit *resource.Quantity, used int64) bool {
		return limit.Cmp(*resource.NewQuantity(used, resource.BinarySI)) < 0
	}
	var total int64
	for _, v := range pod.Spec.Volumes {
		used, ok := use.vols[v.Name]
		total += used
		if ok && v.EmptyDir.SizeLimit != nil && v.EmptyDir.SizeLimit.Sign() == 1 && over(v.EmptyDir.SizeLimit, used) {
			return "emptydirfs.limit", fmt.Sprintf("Usage of EmptyDir volume %q exceeds the limit %q. ", v.Name, v.EmptyDir.SizeLimit.String())
		}
	}
	for _, used := range use.ctrs {
		total += used
	}
	if limit, ok := resourcehelper.PodLimits(pod, resourcehelper.PodResourcesOptions{})[corev1.ResourceEphemeralStorage]; ok && over(&limit, total) {
		return "ephemeralpodfs.limit", fmt.Sprintf("Pod ephemeral local storage usage exceeds the total limit of containers %s. ", limit.String())
	}
	ctrs := slices.DeleteFunc(slices.Clone(pod.Spec.InitContainers), func(c corev1.Container) bool { return !podutil.IsRestartableInitContainer(&c) })
	for _, c := range append(pod.Spec.Containers[:len(pod.Spec.Containers):len(pod.Spec.Containers)], ctrs...) {
		if limit := c.Resources.Limits.StorageEphemeral(); !limit.IsZero() && over(limit, use.ctrs[c.Name]) {
			return "ephemeralcontainerfs.limit", fmt.Sprintf("Container %s exceeded its local ephemeral storage limit %q. ", c.Name, limit.String())
		}
	}
	return "", ""
}

// diskUsage asks init what the pod wrote.
func (tp *tabPod) diskUsage(ctx context.Context, v *vmPod) (diskUsage, error) {
	use := diskUsage{ctrs: map[string]int64{}, vols: map[string]int64{}}
	return use, v.ask(ctx, map[string]any{"disk": diskVolumes(tp.pod)}, func(b []byte) error {
		line := strings.TrimSuffix(string(b), "\n")
		if rest, ok := strings.CutPrefix(line, "vol "); ok {
			bytes, name, _ := strings.Cut(rest, " ")
			n, err := strconv.ParseInt(bytes, 10, 64)
			use.vols[name] = n
			return err
		}
		var i int
		var n int64
		if _, err := fmt.Sscan(line, &i, &n); err != nil {
			return err
		}
		if c := tp.ctrAt(i); c != nil {
			tp.mu.Lock()
			logs := c.logs
			tp.mu.Unlock()
			use.ctrs[c.spec.Name] = n + int64(logs.size())
		}
		return nil
	})
}

// watchStorage evicts the pod once it wrote more than it may.
func (tp *tabPod) watchStorage() {
	t := time.NewTicker(evictionPeriod)
	defer t.Stop()
	for {
		select {
		case <-tp.ctx.Done():
			return
		case <-t.C:
		}
		v, _ := tp.running().(*vmPod)
		if v == nil {
			continue
		}
		ctx, cancel := context.WithTimeout(tp.ctx, evictionPeriod)
		use, err := tp.diskUsage(ctx, v)
		cancel()
		if err != nil {
			continue
		}
		if signal, message := storageExceeded(tp.pod, use); message != "" && tp.fail(corev1.EventTypeWarning, "Evicted", message, evictionGrace) {
			tp.n.counts.inc(evictions, series("eviction_signal", signal))
			return
		}
	}
}
