package main

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"testing"
	"time"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/utils/ptr"
)

func TestReads(t *testing.T) {
	src := func(s corev1.VolumeSource) corev1.Volume { return corev1.Volume{VolumeSource: s} }
	cm := func(name string) *corev1.ConfigMapProjection {
		return &corev1.ConfigMapProjection{LocalObjectReference: corev1.LocalObjectReference{Name: name}}
	}
	token := src(corev1.VolumeSource{Projected: &corev1.ProjectedVolumeSource{Sources: []corev1.VolumeProjection{{ConfigMap: cm(rootCA)}}}})
	tp := &tabPod{pod: &corev1.Pod{Spec: corev1.PodSpec{Volumes: []corev1.Volume{token}}}}
	if tp.reads(false, "") || tp.reads(true, "") {
		t.Error("a pod with only its token reads a ConfigMap")
	}
	tp.pod.Spec.Volumes = append(tp.pod.Spec.Volumes,
		src(corev1.VolumeSource{Secret: &corev1.SecretVolumeSource{SecretName: "a"}}),
		src(corev1.VolumeSource{Projected: &corev1.ProjectedVolumeSource{Sources: []corev1.VolumeProjection{{ConfigMap: cm("b")}}}}))
	for _, c := range []struct {
		secret bool
		name   string
		want   bool
	}{{true, "a", true}, {false, "a", false}, {false, "b", true}, {true, "b", false}, {false, "", true}} {
		if got := tp.reads(c.secret, c.name); got != c.want {
			t.Errorf("reads(%v, %q) = %v", c.secret, c.name, got)
		}
	}
}

func TestToken(t *testing.T) {
	tp, calls, fail := &tabPod{}, 0, error(nil)
	get := func(ttl time.Duration) string {
		token, err := tp.token(context.Background(), "key", func(context.Context) (string, time.Time, error) {
			calls++
			return string(rune('a' + calls - 1)), time.Now().Add(ttl), fail
		})
		if err != nil {
			t.Fatal(err)
		}
		return token
	}
	if got := get(time.Hour) + get(time.Hour); got != "aa" {
		t.Errorf("a token that is fresh: %s", got)
	}
	if left := time.Until(tp.nextToken()); left < 47*time.Minute || left > 48*time.Minute {
		t.Errorf("a token for an hour is old in %v", left)
	}
	tp.tokens["key"] = podToken{"a", time.Now()}
	if got := get(48 * time.Hour); got != "b" {
		t.Errorf("a token that is old: %s", got)
	}
	if left := time.Until(tp.nextToken()); left > 24*time.Hour {
		t.Errorf("a token for two days is old in %v", left)
	}
	tp.tokens["key"], fail = podToken{"b", time.Now()}, errors.New("no")
	if got := get(time.Hour) + get(time.Hour); got != "bb" || calls != 3 {
		t.Errorf("an old token and an error: %s after %d calls", got, calls)
	}
}

func TestNestedDirs(t *testing.T) {
	mounts := func(l ...string) (out []corev1.VolumeMount) {
		for i := 0; i < len(l); i += 2 {
			out = append(out, corev1.VolumeMount{Name: l[i], MountPath: l[i+1]})
		}
		return out
	}
	spec := &corev1.PodSpec{Containers: []corev1.Container{
		{VolumeMounts: mounts("token", "/run/s/token", "tls", "/run/s/", "deep", "/run/s/token/deep", "other", "/run/s2")},
		{VolumeMounts: mounts("tls", "/tls", "deep", "/tls/token/deep", "tls", "/tls/again")},
	}}
	for name, want := range map[string][]string{"tls": {"token", "again", "token/deep"}, "token": {"deep"}, "deep": nil, "other": nil} {
		if got := nestedDirs(spec, name); !slices.Equal(got, want) {
			t.Errorf("%s: %q, want %q", name, got, want)
		}
	}
	var order []string
	for _, m := range orderedMounts(spec.Containers[0].VolumeMounts) {
		order = append(order, m.Name)
	}
	if want := []string{"tls", "other", "token", "deep"}; !slices.Equal(order, want) {
		t.Errorf("order %q, want %q", order, want)
	}
}

func TestNodeFiles(t *testing.T) {
	c := secured(nil, &corev1.SecurityContext{ReadOnlyRootFilesystem: ptr.To(true)})
	c.tp.n, c.tp.uid = &tabNode{}, "u"
	c.spec.VolumeMounts = []corev1.VolumeMount{{Name: "conf", MountPath: "/etc/resolv.conf", SubPath: "resolv.conf"}}
	c.spec.Name = "web"
	c.tp.pod.Spec.Volumes = []corev1.Volume{{Name: "conf", VolumeSource: corev1.VolumeSource{EmptyDir: &corev1.EmptyDirVolumeSource{}}}}
	var got []string
	for _, m := range c.tp.vmMounts(c, nil) {
		m := m.(map[string]any)
		got = append(got, fmt.Sprintln(m["src"], m["dst"], m["ro"]))
	}
	want := []string{
		"/.tabernetes/v/conf/resolv.conf /etc/resolv.conf false\n",
		"/.tabernetes/v/.node/pods/u/etc-hosts /etc/hosts false\n",
		"/.tabernetes/v/.node/sandboxes/" + containerID("u", "", 0) + "/hostname /etc/hostname true\n",
		"/.tabernetes/v/.cgroup-web /sys/fs true\n",
	}
	if !slices.Equal(got, want) {
		t.Errorf("%q, want %q", got, want)
	}
}

// A pod whose persistent volume the browser does not open waits for the next try.
func TestVolumeDoesNotOpen(t *testing.T) {
	pod := &corev1.Pod{ObjectMeta: metav1.ObjectMeta{Name: "db", Namespace: "default", UID: "1"}}
	pod.Spec.Containers = []corev1.Container{{Name: "db", Image: "unmounted"}}
	n, host := fakeNode(t, pod)
	n.sync(pod)
	defer n.pods["1"].stop("", "")

	for i := 0; host.Get("lines").Length() < 2; i++ {
		if i == 100 {
			t.Fatal("the VM did not stop")
		}
		time.Sleep(10 * time.Millisecond)
	}
	p, err := n.cs.CoreV1().Pods("default").Get(context.Background(), "db", metav1.GetOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if s := p.Status.ContainerStatuses[0].State; p.Status.Phase != corev1.PodPending || s.Waiting == nil || s.Waiting.Reason != "ContainerCreating" {
		t.Errorf("%s, %+v", p.Status.Phase, s)
	}
	var got []string
	for len(n.events) > 0 {
		if e := <-n.events; e.typ == corev1.EventTypeWarning {
			got = append(got, e.reason+" "+e.message)
		}
	}
	if want := `FailedMount MountVolume.SetUp failed for volume "pv-1" : no files`; !slices.Equal(got, []string{want}) {
		t.Errorf("events %q, want %q", got, want)
	}
}

// A pod that waits for a ConfigMap or Secret goes on when that comes, not at the next try.
func TestMissingConfigComes(t *testing.T) {
	ref := corev1.LocalObjectReference{Name: "s"}
	env := []corev1.EnvFromSource{{SecretRef: &corev1.SecretEnvSource{LocalObjectReference: ref}}}
	for name, spec := range map[string]corev1.PodSpec{
		"a variable":               {Containers: []corev1.Container{{Name: "web", Image: "web:1", EnvFrom: env}}},
		"a variable of one of two": {Containers: []corev1.Container{{Name: "side", Image: "side"}, {Name: "web", Image: "web:1", EnvFrom: env}}},
		"a volume": {
			Containers: []corev1.Container{{Name: "web", Image: "web:1"}},
			Volumes:    []corev1.Volume{{Name: "v", VolumeSource: corev1.VolumeSource{Secret: &corev1.SecretVolumeSource{SecretName: "s"}}}},
		},
	} {
		t.Run(name, func(t *testing.T) {
			spec.EnableServiceLinks = ptr.To(false)
			pod := &corev1.Pod{ObjectMeta: metav1.ObjectMeta{Name: "web", Namespace: "default", UID: "1"}, Spec: spec}
			n, _ := fakeNode(t, pod)
			n.sync(pod)
			tp := n.pods["1"]
			defer tp.stop("", "")
			c := tp.container("web")
			running := func() bool {
				tp.mu.Lock()
				defer tp.mu.Unlock()
				return c.status.State.Running != nil
			}
			for i := 0; !slices.ContainsFunc(drainEvents(n), func(e tabEvent) bool { return e.reason == "Failed" || e.reason == "FailedMount" }); i++ {
				if i == 100 {
					t.Fatal("no event for the missing Secret")
				}
				time.Sleep(10 * time.Millisecond)
			}
			refreshReaders(true, "default", "other")
			refreshReaders(false, "default", "s")
			time.Sleep(50 * time.Millisecond)
			if running() {
				t.Fatal("runs without its Secret")
			}
			if _, err := n.cs.CoreV1().Secrets("default").Create(t.Context(), &corev1.Secret{ObjectMeta: metav1.ObjectMeta{Name: "s", Namespace: "default"}}, metav1.CreateOptions{}); err != nil {
				t.Fatal(err)
			}
			start := time.Now()
			refreshReaders(true, "default", "s")
			for !running() {
				if time.Since(start) > configRetry/2 {
					t.Fatal("still waits for its Secret")
				}
				time.Sleep(10 * time.Millisecond)
			}
		})
	}
}

func drainEvents(n *tabNode) (l []tabEvent) {
	for len(n.events) > 0 {
		l = append(l, <-n.events)
	}
	return l
}
