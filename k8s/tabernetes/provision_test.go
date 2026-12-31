package main

import (
	"bytes"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"google.golang.org/protobuf/encoding/protowire"
	corev1 "k8s.io/api/core/v1"
	storagev1 "k8s.io/api/storage/v1"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/utils/ptr"
)

func TestNewVolume(t *testing.T) {
	pvc := &corev1.PersistentVolumeClaim{
		ObjectMeta: metav1.ObjectMeta{Namespace: "default", Name: "data-db-0", UID: "1234"},
		Spec: corev1.PersistentVolumeClaimSpec{
			AccessModes: []corev1.PersistentVolumeAccessMode{corev1.ReadWriteOnce},
			Resources:   corev1.VolumeResourceRequirements{Requests: corev1.ResourceList{corev1.ResourceStorage: resource.MustParse("10Mi")}},
		},
	}
	sc := &storagev1.StorageClass{ObjectMeta: metav1.ObjectMeta{Name: "standard"}, Provisioner: provisionerName, ReclaimPolicy: ptr.To(corev1.PersistentVolumeReclaimRetain)}
	pv := newVolume(pvc, sc)
	if pv.Name != "pvc-1234" || pv.Spec.ClaimRef.Name != "data-db-0" || pv.Spec.ClaimRef.UID != "1234" {
		t.Errorf("name or claim: %s %+v", pv.Name, pv.Spec.ClaimRef)
	}
	if q := pv.Spec.Capacity[corev1.ResourceStorage]; q.String() != "10Mi" {
		t.Errorf("capacity %s", q.String())
	}
	if pv.Spec.PersistentVolumeReclaimPolicy != corev1.PersistentVolumeReclaimRetain || pv.Spec.StorageClassName != "standard" {
		t.Errorf("reclaim %s, class %s", pv.Spec.PersistentVolumeReclaimPolicy, pv.Spec.StorageClassName)
	}
	if pv.Annotations[annProvisionedBy] != provisionerName || pv.Spec.CSI == nil || pv.Spec.CSI.VolumeHandle != pv.Name {
		t.Errorf("annotations %v, source %+v", pv.Annotations, pv.Spec.PersistentVolumeSource)
	}
	req := pv.Spec.NodeAffinity.Required.NodeSelectorTerms[0].MatchExpressions[0]
	if req.Key != roleBrowser || req.Operator != corev1.NodeSelectorOpExists {
		t.Errorf("node affinity %+v", req)
	}
	// the data is in the browser of the control plane, a guest has another one
	if req = pv.Spec.NodeAffinity.Required.NodeSelectorTerms[0].MatchExpressions[1]; req.Key != guestLabel || req.Operator != corev1.NodeSelectorOpDoesNotExist {
		t.Errorf("node affinity %+v", req)
	}
	// or a node of join --here
	if req = pv.Spec.NodeAffinity.Required.NodeSelectorTerms[1].MatchExpressions[0]; req.Key != volumeLabel || req.Operator != corev1.NodeSelectorOpExists {
		t.Errorf("node affinity %+v", req)
	}
}

func TestCurrentVolume(t *testing.T) {
	stored := func(pv *corev1.PersistentVolume) []byte {
		raw, err := pv.Marshal()
		if err != nil {
			t.Fatal(err)
		}
		return append([]byte("k8s\x00"), protowire.AppendBytes(protowire.AppendTag(nil, 2, protowire.BytesType), raw)...)
	}
	old := &corev1.PersistentVolume{
		ObjectMeta: metav1.ObjectMeta{Name: "pvc-1", Annotations: map[string]string{annProvisionedBy: provisionerName}},
		Spec: corev1.PersistentVolumeSpec{PersistentVolumeSource: corev1.PersistentVolumeSource{Local: &corev1.LocalVolumeSource{Path: "/var/lib/tabernetes/volumes/pvc-1"}}, NodeAffinity: &corev1.VolumeNodeAffinity{Required: &corev1.NodeSelector{NodeSelectorTerms: []corev1.NodeSelectorTerm{{
			MatchExpressions: []corev1.NodeSelectorRequirement{{Key: corev1.LabelOSStable, Operator: corev1.NodeSelectorOpIn, Values: []string{"browser"}}},
		}}}}},
	}
	now := old.DeepCopy()
	now.Spec.NodeAffinity = volumeAffinity()
	now.Spec.PersistentVolumeSource = volumeSource("pvc-1")
	restored := now.DeepCopy() // by the user, for the data of a retained volume
	restored.Name = "restored"
	other := old.DeepCopy()
	other.Annotations = nil // of the user
	for _, tc := range []struct {
		name, key string
		in, want  []byte
	}{
		{"old", "/registry/persistentvolumes/pvc-1", stored(old), stored(now)},
		{"current", "/registry/persistentvolumes/pvc-1", stored(now), stored(now)},
		{"another name than its volume", "/registry/persistentvolumes/restored", stored(restored), stored(restored)},
		{"of the user", "/registry/persistentvolumes/x", stored(other), stored(other)},
		{"other kind", "/registry/pods/default/x", stored(old), stored(old)},
		{"broken", "/registry/persistentvolumes/y", []byte("k8s\x00\xff"), []byte("k8s\x00\xff")},
	} {
		if got := currentVolume(tc.key, tc.in); !bytes.Equal(got, tc.want) {
			t.Errorf("%s: %q, want %q", tc.name, got, tc.want)
		}
	}
}

// A pod that replaces another one gets the volume as soon as that one let go of it.
func TestTakeVolume(t *testing.T) {
	old := &tabPod{name: "old", ctx: t.Context()}
	next := &tabPod{name: "new", ctx: t.Context()}
	take := func(tp *tabPod, gen int) *volumeBusy {
		t.Helper()
		err := tp.takeVolume("vol", "pvc-1", gen)
		var busy *volumeBusy
		if err != nil && !errors.As(fmt.Errorf("MountVolume.SetUp failed: %w", err), &busy) {
			t.Fatal(err)
		}
		return busy
	}
	if take(old, 1) != nil || take(old, 1) != nil {
		t.Fatal("the first pod does not get the volume")
	}
	if busy := take(old, 2); busy == nil || !strings.Contains(busy.Error(), "still being written back") {
		t.Errorf("the next sandbox of the pod: %v", busy)
	}
	busy := take(next, 1)
	if busy == nil || busy.Error() != `Multi-Attach error for volume "pvc-1" Volume is already used by pod(s) old` {
		t.Fatalf("the next pod: %v", busy)
	}
	if waitVolume(t.Context(), busy, time.Millisecond) {
		t.Error("the volume is free while the pod runs")
	}
	time.AfterFunc(20*time.Millisecond, func() { old.releaseVolumes(1) })
	if !waitVolume(t.Context(), busy, 10*time.Second) {
		t.Error("the volume does not get free")
	}
	if busy := take(next, 1); busy != nil {
		t.Errorf("the volume is free, but: %v", busy)
	}
	// its sandbox ends: it keeps the volume until it wrote it back, and takes no other one
	next.endVolumes(1)
	if err := next.takeVolume("other", "pvc-2", 1); err == nil || volumeInUse("other") {
		t.Errorf("a sandbox that ended takes a volume: %v", err)
	}
	if busy := take(next, 2); busy == nil {
		t.Error("the next sandbox gets the volume before the last one wrote it back")
	}
	next.releaseVolumes(1)
	if busy := take(next, 2); busy != nil {
		t.Errorf("the next sandbox: %v", busy)
	}
	next.releaseVolumes(2)
	if volumeInUse("vol") {
		t.Error("still in use")
	}
}
