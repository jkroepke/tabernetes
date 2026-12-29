package main

import (
	"testing"

	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/kubernetes/fake"
	"k8s.io/utils/ptr"

	deploymentutil "k8s.io/kubernetes/pkg/controller/deployment/util"
)

func TestStaleDeployments(t *testing.T) {
	const replicas = 2
	meta := func(name, owner string) metav1.ObjectMeta {
		m := metav1.ObjectMeta{Name: name, Namespace: "default", UID: types.UID(name)}
		if owner != "" {
			m.OwnerReferences = []metav1.OwnerReference{{UID: types.UID(owner), Controller: ptr.To(true)}}
		}
		return m
	}
	cs := fake.NewClientset()
	// gone: both pods went with their nodes; half: one is on a paired node; here: both are
	for name, left := range map[string]int{"gone": 0, "half": 1, "here": 2} {
		d := &appsv1.Deployment{
			ObjectMeta: meta(name, ""),
			Spec:       appsv1.DeploymentSpec{Replicas: ptr.To[int32](replicas), Strategy: appsv1.DeploymentStrategy{Type: appsv1.RecreateDeploymentStrategyType}},
			Status: appsv1.DeploymentStatus{Replicas: replicas, ReadyReplicas: replicas, AvailableReplicas: replicas,
				Conditions: []appsv1.DeploymentCondition{{Type: appsv1.DeploymentAvailable, Status: corev1.ConditionTrue}}},
		}
		rs := &appsv1.ReplicaSet{ObjectMeta: meta(name+"-rs", name), Status: appsv1.ReplicaSetStatus{Replicas: replicas, ReadyReplicas: replicas, AvailableReplicas: replicas}}
		if err := cs.Tracker().Add(d); err != nil {
			t.Fatal(err)
		}
		if err := cs.Tracker().Add(rs); err != nil {
			t.Fatal(err)
		}
		for i := range left {
			pod := &corev1.Pod{ObjectMeta: meta(name+string(rune('a'+i)), name+"-rs"), Status: corev1.PodStatus{Conditions: []corev1.PodCondition{{Type: corev1.PodReady, Status: corev1.ConditionTrue}}}}
			if err := cs.Tracker().Add(pod); err != nil {
				t.Fatal(err)
			}
		}
	}
	if err := staleDeployments(t.Context(), cs); err != nil {
		t.Fatal(err)
	}
	for name, want := range map[string]int32{"gone": 0, "half": 1, "here": 2} {
		rs, err := cs.AppsV1().ReplicaSets("default").Get(t.Context(), name+"-rs", metav1.GetOptions{})
		if err != nil {
			t.Fatal(err)
		}
		if s := rs.Status; s.ReadyReplicas != want || s.AvailableReplicas != want {
			t.Errorf("ReplicaSet of %s: %+v", name, s)
		}
		d, err := cs.AppsV1().Deployments("default").Get(t.Context(), name, metav1.GetOptions{})
		if err != nil {
			t.Fatal(err)
		}
		if s := d.Status; s.ReadyReplicas != want || s.AvailableReplicas != want || s.UnavailableReplicas != replicas-want {
			t.Errorf("%s: %+v", name, s)
		}
		available := deploymentutil.GetDeploymentCondition(d.Status, appsv1.DeploymentAvailable).Status == corev1.ConditionTrue
		if available != (want == replicas) {
			t.Errorf("%s: available is %v", name, available)
		}
	}
}
