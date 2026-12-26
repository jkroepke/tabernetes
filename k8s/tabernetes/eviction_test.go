package main

import (
	"testing"

	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/resource"
	"k8s.io/utils/ptr"
)

func TestStorageExceeded(t *testing.T) {
	limit := func(s string) corev1.ResourceRequirements {
		if s == "" {
			return corev1.ResourceRequirements{}
		}
		return corev1.ResourceRequirements{Limits: corev1.ResourceList{corev1.ResourceEphemeralStorage: resource.MustParse(s)}}
	}
	pod := func(web, sidecar string, volumes ...corev1.Volume) *corev1.Pod {
		return &corev1.Pod{Spec: corev1.PodSpec{
			InitContainers: []corev1.Container{{Name: "init"}, {Name: "log", RestartPolicy: ptr.To(corev1.ContainerRestartPolicyAlways), Resources: limit(sidecar)}},
			Containers:     []corev1.Container{{Name: "web", Resources: limit(web)}},
			Volumes:        volumes,
		}}
	}
	empty := func(name, size string, medium corev1.StorageMedium) corev1.Volume {
		e := &corev1.EmptyDirVolumeSource{Medium: medium}
		if size != "" {
			e.SizeLimit = ptr.To(resource.MustParse(size))
		}
		return corev1.Volume{Name: name, VolumeSource: corev1.VolumeSource{EmptyDir: e}}
	}
	const mi = 1 << 20
	critical := pod("5Mi", "")
	critical.Spec.Priority = ptr.To[int32](2000001000)
	for name, c := range map[string]struct {
		pod     *corev1.Pod
		watched bool
		use     diskUsage
		signal  string
		message string
	}{
		"no limit":        {pod("", "", empty("a", "", "")), false, diskUsage{map[string]int64{"web": 900 * mi}, map[string]int64{"a": 900 * mi}}, "", ""},
		"critical":        {pod: critical},
		"below":           {pod("5Mi", ""), true, diskUsage{map[string]int64{"web": 5 * mi}, nil}, "", ""},
		"the container":   {pod("5Mi", "20Mi"), true, diskUsage{map[string]int64{"web": 5*mi + 1}, nil}, "ephemeralcontainerfs.limit", `Container web exceeded its local ephemeral storage limit "5Mi". `},
		"the sidecar":     {pod("20Mi", "5Mi"), true, diskUsage{map[string]int64{"log": 6 * mi}, nil}, "ephemeralcontainerfs.limit", `Container log exceeded its local ephemeral storage limit "5Mi". `},
		"the pod":         {pod("5Mi", ""), true, diskUsage{map[string]int64{"web": 6 * mi}, nil}, "ephemeralpodfs.limit", "Pod ephemeral local storage usage exceeds the total limit of containers 5Mi. "},
		"with a volume":   {pod("5Mi", "", empty("a", "", "")), true, diskUsage{map[string]int64{"web": 3 * mi}, map[string]int64{"a": 3 * mi}}, "ephemeralpodfs.limit", "Pod ephemeral local storage usage exceeds the total limit of containers 5Mi. "},
		"the volume":      {pod("", "", empty("a", "1Mi", "")), true, diskUsage{nil, map[string]int64{"a": 2 * mi}}, "emptydirfs.limit", `Usage of EmptyDir volume "a" exceeds the limit "1Mi". `},
		"a volume in RAM": {pod("", "", empty("a", "1Mi", corev1.StorageMediumMemory)), false, diskUsage{}, "", ""},
	} {
		if got := limitsStorage(c.pod); got != c.watched {
			t.Errorf("%s: watched: %v", name, got)
		}
		if signal, message := storageExceeded(c.pod, c.use); signal != c.signal || message != c.message {
			t.Errorf("%s: %s, %q", name, signal, message)
		}
	}
	if got := diskVolumes(pod("", "", empty("a", "", ""), empty("b", "", corev1.StorageMediumMemory))); len(got) != 1 || got[0] != "a" {
		t.Errorf("volumes: %v", got)
	}
}

func TestLogSize(t *testing.T) {
	b := newLogBuffer()
	for range 6000 {
		_, _ = b.Write([]byte("0123456789abcde\n"))
	}
	n := len(b.lines)
	_, _ = b.Write([]byte("end"))
	if got := b.size(); n > 5000 || got != n*16+3 {
		t.Errorf("%d bytes in %d lines", got, n)
	}
}
