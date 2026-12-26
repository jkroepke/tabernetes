package main

import (
	"context"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/utils/ptr"
)

func TestImageVolumes(t *testing.T) {
	for _, tt := range []struct {
		name, volume, vm, web, side string
		events                      []string // of the pod itself
	}{
		{"there", "files:1", "vm web side files:1", "running", "running", []string{
			`Pulled Container image "files:1" already present on machine and can be accessed by the pod`,
		}},
		{"missing", "missing", "vm web side missing", "ErrImagePull", "ContainerCreating", []string{
			`Failed Failed to pull image "missing": not found`,
			`BackOff Back-off pulling image "missing"`,
		}},
		{"bad name", "Files", "", "InvalidImageName", "ContainerCreating", []string{
			"InspectFailed Failed to apply default image tag \"Files\": couldn't parse image name \"Files\": invalid reference format: repository name (library/Files) must be lowercase",
		}},
	} {
		t.Run(tt.name, func(t *testing.T) {
			pod := &corev1.Pod{ObjectMeta: metav1.ObjectMeta{Name: "web", Namespace: "default", UID: "1"}}
			pod.Spec = corev1.PodSpec{
				EnableServiceLinks:            ptr.To(false),
				TerminationGracePeriodSeconds: ptr.To(int64(1)),
				Containers: []corev1.Container{
					{Name: "web", Image: "web", VolumeMounts: []corev1.VolumeMount{{Name: "files", MountPath: "/files"}}},
					{Name: "side", Image: "side"},
				},
				Volumes: []corev1.Volume{{Name: "files", VolumeSource: corev1.VolumeSource{Image: &corev1.ImageVolumeSource{Reference: tt.volume}}}},
			}
			n, host := fakeNode(t, pod)
			n.sync(pod)
			defer n.pods["1"].stop("", "")

			want, now := fmt.Sprintf("%s: %s %s", tt.vm, tt.web, tt.side), ""
			for range 100 {
				time.Sleep(10 * time.Millisecond)
				now = ""
				if host.Get("lines").Length() > 0 {
					now = host.Get("lines").Index(0).String()
				}
				now += ":"
				p, err := n.cs.CoreV1().Pods("default").Get(context.Background(), "web", metav1.GetOptions{})
				if err != nil {
					t.Fatal(err)
				}
				for _, s := range p.Status.ContainerStatuses {
					switch {
					case s.State.Running != nil:
						now += " running"
					case s.State.Waiting != nil:
						now += " " + s.State.Waiting.Reason
					}
				}
				if now == want {
					break
				}
			}
			if now != want {
				t.Errorf("got %q, want %q", now, want)
			}

			if tt.web == "ErrImagePull" {
				var w *corev1.ContainerStateWaiting
				for range 40 {
					time.Sleep(50 * time.Millisecond)
					p, _ := n.cs.CoreV1().Pods("default").Get(context.Background(), "web", metav1.GetOptions{})
					if w = p.Status.ContainerStatuses[0].State.Waiting; w != nil && w.Reason == "ImagePullBackOff" {
						break
					}
				}
				if w == nil || w.Reason+" "+w.Message != `ImagePullBackOff Back-off pulling image "missing": ErrImagePull: not found` {
					t.Errorf("after a second: %v", w)
				}
			}

			of := map[string][]string{}
			for len(n.events) > 0 {
				e := <-n.events
				of[e.ref.FieldPath] = append(of[e.ref.FieldPath], e.reason+" "+e.message)
			}
			if !slices.Equal(of[""], tt.events) {
				t.Errorf("events of the pod %q, want %q", of[""], tt.events)
			}
			web := strings.Join(of["spec.containers{web}"], "\n")
			if ok := strings.Contains(web, "Created Created container: web"); ok != (tt.web == "running") {
				t.Errorf("created %v: %s", ok, web)
			}
			if tt.web != "running" && !strings.Contains(web, "Failed Error: "+tt.web) {
				t.Errorf("no event of the failed volume: %s", web)
			}
		})
	}
}
