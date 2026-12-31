package main

import (
	"bytes"
	"testing"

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
