package main

import (
	"context"
	"testing"

	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"
)

func TestAdmission(t *testing.T) {
	pod := func(name string, change func(*corev1.PodSpec, *corev1.Container)) *corev1.Pod {
		p := &corev1.Pod{ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: "default", UID: types.UID(name)}}
		p.Spec = corev1.PodSpec{NodeName: "tab-1", Containers: []corev1.Container{{Name: "c", Image: "c"}}}
		if change != nil {
			change(&p.Spec, &p.Spec.Containers[0])
		}
		return p
	}
	port := func(ip string) func(*corev1.PodSpec, *corev1.Container) {
		return func(_ *corev1.PodSpec, c *corev1.Container) {
			c.Ports = []corev1.ContainerPort{{ContainerPort: 80, HostPort: 8080, HostIP: ip, Protocol: corev1.ProtocolTCP}}
		}
	}
	disk := func(s *corev1.PodSpec, _ *corev1.Container) { s.NodeSelector = map[string]string{"disk": "ssd"} }

	first := pod("first", port("127.0.0.1"))
	n, _ := fakeNode(t, first)
	admit := func(p *corev1.Pod, reason, msg string) {
		t.Helper()
		if r, m := n.admit(p); r != reason || m != msg {
			t.Errorf("%s: %q %q, want %q %q", p.Name, r, m, reason, msg)
		}
	}
	admit(first, "", "")
	n.pods["first"] = n.newPod(first)
	admit(pod("other-ip", port("100.80.1.1")), "", "")
	admit(pod("same-port", port("")), "NodePorts", "Predicate NodePorts failed: node(s) didn't have free ports for the requested pod ports")
	admit(pod("linux", func(s *corev1.PodSpec, _ *corev1.Container) {
		s.NodeSelector = map[string]string{corev1.LabelOSStable: "linux"}
	}), "", "")
	admit(pod("windows", func(s *corev1.PodSpec, _ *corev1.Container) { s.OS = &corev1.PodOS{Name: corev1.Windows} }),
		"PodOSNotSupported", "Failed to admit pod as the OS field doesn't match node OS")
	admit(pod("disk", disk), "NodeAffinity", "Predicate NodeAffinity failed: node(s) didn't match Pod's node affinity/selector")
	node := n.node()
	node.Labels["disk"] = "ssd"
	if _, err := n.cs.CoreV1().Nodes().Create(context.Background(), node, metav1.CreateOptions{}); err != nil {
		t.Fatal(err)
	}
	admit(pod("disk", disk), "", "")
	admit(pod("large", func(_ *corev1.PodSpec, c *corev1.Container) { c.Resources = limits("1", "100Gi") }),
		"OutOfmemory", "Node didn't have enough resource: memory, requested: 107374182400, used: 0, capacity: "+node.Status.Capacity.Memory().AsDec().String())
	storage := func(size string) func(*corev1.PodSpec, *corev1.Container) {
		return func(_ *corev1.PodSpec, c *corev1.Container) {
			c.Resources.Requests = corev1.ResourceList{corev1.ResourceEphemeralStorage: resource.MustParse(size)}
		}
	}
	admit(pod("chart", storage("50Mi")), "", "")
	admit(pod("data", storage("5Gi")),
		"OutOfephemeral-storage", "Node didn't have enough resource: ephemeral-storage, requested: 5368709120, used: 0, capacity: 4294967296")
	admit(pod("extended", func(_ *corev1.PodSpec, c *corev1.Container) {
		c.Resources.Requests = corev1.ResourceList{"example.com/dongle": *node.Status.Capacity.Pods()}
	}), "", "")
	for _, name := range []string{"2", "3", "4", "5", "6", "7", "8"} {
		p := pod(name, nil)
		admit(p, "", "")
		n.pods[p.UID] = n.newPod(p)
	}
	admit(pod("9", nil), "OutOfpods", "Node didn't have enough resource: pods, requested: 1, used: 8, capacity: 8")
	// a pod that is over makes room, and its port is free again
	n.pods["first"].phase = corev1.PodSucceeded
	admit(pod("9", port("")), "", "")
}
