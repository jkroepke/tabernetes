package main

import (
	"testing"

	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/resource"
)

func TestCgroupFiles(t *testing.T) {
	list := func(cpu, memory string) corev1.ResourceList {
		l := corev1.ResourceList{}
		if cpu != "" {
			l[corev1.ResourceCPU] = resource.MustParse(cpu)
		}
		if memory != "" {
			l[corev1.ResourceMemory] = resource.MustParse(memory)
		}
		return l
	}
	for _, tc := range []struct {
		pod                 *corev1.ResourceRequirements
		ctr                 corev1.ResourceRequirements
		cpu, weight, memory string
	}{
		{cpu: "max 100000\n", weight: "1\n", memory: "max\n"},
		{ctr: corev1.ResourceRequirements{Requests: list("100m", "64Mi"), Limits: list("500m", "128Mi")}, cpu: "50000 100000\n", weight: "17\n", memory: "134217728\n"},
		// without a request, the limit counts
		{ctr: corev1.ResourceRequirements{Limits: list("1", "")}, cpu: "100000 100000\n", weight: "100\n", memory: "max\n"},
		{ctr: corev1.ResourceRequirements{Limits: list("5m", "")}, cpu: "1000 100000\n", weight: "2\n", memory: "max\n"},
		{pod: &corev1.ResourceRequirements{Limits: list("2", "1Gi")}, ctr: corev1.ResourceRequirements{Limits: list("1", "")}, cpu: "100000 100000\n", weight: "100\n", memory: "1073741824\n"},
	} {
		got := map[string]string{}
		for _, f := range cgroupFiles(&corev1.PodSpec{Resources: tc.pod}, &corev1.Container{Resources: tc.ctr}) {
			got[f.path] = string(f.data)
		}
		for name, want := range map[string]string{"cpu.max": tc.cpu, "cpu.weight": tc.weight, "memory.max": tc.memory} {
			if got["cgroup/"+name] != want {
				t.Errorf("%+v: %s is %q, want %q", tc.ctr, name, got["cgroup/"+name], want)
			}
		}
	}
}
