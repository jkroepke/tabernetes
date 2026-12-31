package main

import (
	"context"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes/fake"
	"k8s.io/utils/ptr"
)

// What the env of a container needs may come while the containers before it
// run, and the other containers do not wait for it.
func TestEnvFromASecret(t *testing.T) {
	env := []corev1.EnvVar{{Name: "PASSWORD", ValueFrom: &corev1.EnvVarSource{SecretKeyRef: &corev1.SecretKeySelector{
		LocalObjectReference: corev1.LocalObjectReference{Name: "made"}, Key: "auth",
	}}}}
	for _, tt := range []struct {
		name        string
		inits, ctrs []corev1.Container
		first       string // before the Secret is there
		vm          []string
		last        []string
	}{
		{
			"an init container makes it",
			[]corev1.Container{{Name: "setup", Image: "a"}},
			[]corev1.Container{{Name: "main", Image: "b", Env: env}},
			"Pending setup:running main:PodInitializing",
			[]string{"vm a"}, []string{"add 1 b", "start 1"},
		},
		{
			"another container goes on",
			nil,
			[]corev1.Container{{Name: "main", Image: "b", Env: env}, {Name: "side", Image: "c"}},
			"Pending main:CreateContainerConfigError side:running",
			[]string{"vm b c"}, []string{"add 2 b", "start 2"},
		},
		{
			"the only container waits",
			nil,
			[]corev1.Container{{Name: "main", Image: "b", Env: env}},
			"Pending main:CreateContainerConfigError",
			[]string{"vm b"}, nil,
		},
	} {
		t.Run(tt.name, func(t *testing.T) {
			ctx := context.Background()
			pod := &corev1.Pod{ObjectMeta: metav1.ObjectMeta{Name: "web", Namespace: "default", UID: "1"}}
			pod.Spec = corev1.PodSpec{
				EnableServiceLinks:            ptr.To(false),
				TerminationGracePeriodSeconds: ptr.To(int64(1)),
				InitContainers:                tt.inits,
				Containers:                    tt.ctrs,
			}
			n, host := fakeNode(t, pod)
			n.sync(pod)
			defer n.pods["1"].stop("", "")

			seen := 0
			step := func(state string, want []string) {
				t.Helper()
				var got []string
				var now string
				for range 400 {
					time.Sleep(10 * time.Millisecond)
					got = nil
					for i := seen; i < host.Get("lines").Length(); i++ {
						got = append(got, host.Get("lines").Index(i).String())
					}
					p, err := n.cs.CoreV1().Pods("default").Get(ctx, "web", metav1.GetOptions{})
					if err != nil {
						t.Fatal(err)
					}
					now = string(p.Status.Phase)
					for _, s := range slices.Concat(p.Status.InitContainerStatuses, p.Status.ContainerStatuses) {
						word := "ended"
						if s.State.Running != nil {
							word = "running"
						} else if s.State.Waiting != nil {
							word = s.State.Waiting.Reason
						}
						now += " " + s.Name + ":" + word
					}
					if slices.Equal(got, want) && now == state {
						seen += len(got)
						return
					}
				}
				t.Fatalf("%q %q, want %q %q", now, got, state, want)
			}
			step(tt.first, tt.vm)
			secret := &corev1.Secret{ObjectMeta: metav1.ObjectMeta{Name: "made", Namespace: "default"}, Data: map[string][]byte{"auth": []byte("s3cret")}}
			if _, err := n.cs.CoreV1().Secrets("default").Create(ctx, secret, metav1.CreateOptions{}); err != nil {
				t.Fatal(err)
			}
			last := "Running"
			if tt.inits != nil {
				host.Call("exit", 0, 0)
				last += " setup:ended"
			}
			for _, c := range tt.ctrs {
				last += " " + c.Name + ":running"
			}
			step(last, tt.last)
			if got := host.Get("envs").Get("main").String(); !strings.Contains(got, "PASSWORD=s3cret") {
				t.Errorf("env %q", got)
			}
			failed := 0
			for len(n.events) > 0 {
				if e := <-n.events; e.reason == "Failed" && e.message == `Error: secret "made" not found` {
					failed++
				}
			}
			if want := len(strings.Split(tt.first, "ConfigError")) - 1; failed != want {
				t.Errorf("%d events about the Secret, want %d", failed, want)
			}
		})
	}
}

func TestSubPath(t *testing.T) {
	env := []string{"NAME=web", "EMPTY=", "UP=..", "ROOT=/"}
	for _, tt := range []struct{ expr, want, err string }{
		{"$(NAME)/logs", "web/logs", ""},
		{"$(OTHER)/$(EMPTY)/$(NAME)/$(OTHER)", "", "missing value for EMPTY, OTHER"},
		{"$(UP)/x", "", "unable to provision SubPath `../x`: must not contain '..'"},
		{"$(ROOT)x", "", "error SubPath `/x` must not be an absolute path"},
	} {
		got, err := subPath(corev1.VolumeMount{SubPathExpr: tt.expr}, env)
		if msg := fmt.Sprint(err); got != tt.want || err != nil && msg != tt.err || err == nil && tt.err != "" {
			t.Errorf("%s: %q, %v", tt.expr, got, err)
		}
	}
}

// Who owns the files of a volume, and who can read the token in it.
func TestVolumeFileOwners(t *testing.T) {
	one, two := ptr.To(int64(1000)), ptr.To(int64(2000))
	cm := &corev1.ConfigMap{ObjectMeta: metav1.ObjectMeta{Name: "app", Namespace: "default"}, Data: map[string]string{"a": "1", "b": "2"}}
	token := func(user *int64) corev1.VolumeProjection {
		return corev1.VolumeProjection{ServiceAccountToken: &corev1.ServiceAccountTokenProjection{Path: "token", User: user}}
	}
	config := corev1.VolumeProjection{ConfigMap: &corev1.ConfigMapProjection{
		LocalObjectReference: corev1.LocalObjectReference{Name: "app"},
		Items:                []corev1.KeyToPath{{Key: "a", Path: "a"}, {Key: "b", Path: "b", Mode: ptr.To(int32(0o400)), User: two}},
	}}
	projected := func(user *int64, sources ...corev1.VolumeProjection) corev1.VolumeSource {
		return corev1.VolumeSource{Projected: &corev1.ProjectedVolumeSource{DefaultUser: user, Sources: sources}}
	}
	for _, tt := range []struct {
		name  string
		pod   *corev1.PodSecurityContext
		ctrs  []*int64 // runAsUser of each container
		vol   corev1.VolumeSource
		files string
	}{
		{"root", nil, []*int64{nil}, projected(nil, token(nil), config), "token:644:0 a:644:0 b:400:2000"},
		{"the user of the pod", &corev1.PodSecurityContext{RunAsUser: one}, []*int64{nil, nil}, projected(nil, token(nil), config), "token:600:1000 a:644:0 b:400:2000"},
		{"a group", &corev1.PodSecurityContext{FSGroup: two}, []*int64{nil}, projected(nil, token(nil)), "token:600:0"},
		{"the same user in every container", nil, []*int64{one, one}, projected(nil, token(nil)), "token:600:1000"},
		{"different users", nil, []*int64{one, two}, projected(nil, token(nil)), "token:644:0"},
		{"one without a user", nil, []*int64{one, nil}, projected(nil, token(nil)), "token:644:0"},
		{"the user of the volume", nil, []*int64{nil}, projected(one, token(nil), config), "token:600:1000 a:644:1000 b:400:2000"},
		{"the user of the token", nil, []*int64{one}, projected(one, token(two)), "token:600:2000"},
		{
			"a ConfigMap", nil,
			[]*int64{nil},
			corev1.VolumeSource{ConfigMap: &corev1.ConfigMapVolumeSource{LocalObjectReference: corev1.LocalObjectReference{Name: "app"}, DefaultUser: one}},
			"a:644:1000 b:644:1000",
		},
	} {
		t.Run(tt.name, func(t *testing.T) {
			pod := &corev1.Pod{ObjectMeta: metav1.ObjectMeta{Name: "web", Namespace: "default"}, Spec: corev1.PodSpec{SecurityContext: tt.pod}}
			for _, u := range tt.ctrs {
				c := corev1.Container{}
				if u != nil {
					c.SecurityContext = &corev1.SecurityContext{RunAsUser: u}
				}
				pod.Spec.Containers = append(pod.Spec.Containers, c)
			}
			tp := &tabPod{n: &tabNode{cs: fake.NewClientset(cm)}, pod: pod, name: "web", namespace: "default"}
			tp.tokens = map[string]podToken{" 0": {"secret", time.Now().Add(time.Hour)}}
			v, err := tp.volume(t.Context(), corev1.Volume{Name: "v", VolumeSource: tt.vol}, 1)
			if err != nil {
				t.Fatal(err)
			}
			var got []string
			for _, f := range v.files {
				got = append(got, fmt.Sprintf("%s:%o:%d", f.path, f.mode, f.uid))
			}
			if s := strings.Join(got, " "); s != tt.files {
				t.Errorf("got %s, want %s", s, tt.files)
			}
		})
	}
}

// TestDownwardAPILimits: a container without a limit has the one of the pod, or
// the size of the VM.
func TestDownwardAPILimits(t *testing.T) {
	limits := func(cpu, memory string) corev1.ResourceRequirements {
		l := corev1.ResourceList{}
		for name, q := range map[corev1.ResourceName]string{corev1.ResourceCPU: cpu, corev1.ResourceMemory: memory} {
			if q != "" {
				l[name] = resource.MustParse(q)
			}
		}
		return corev1.ResourceRequirements{Limits: l}
	}
	for _, tt := range []struct {
		name string
		pod  *corev1.ResourceRequirements
		ctr  corev1.ResourceRequirements
		want string
	}{
		{"none", nil, limits("", ""), "1000 1024"},
		{"of the container", nil, limits("200m", "64Mi"), "200 64"},
		{"of the pod", ptr.To(limits("300m", "128Mi")), limits("", ""), "300 128"},
		{"both", ptr.To(limits("300m", "128Mi")), limits("200m", ""), "200 128"},
	} {
		c := corev1.Container{Name: "c", Resources: tt.ctr}
		tp := &tabPod{n: &tabNode{}, pod: &corev1.Pod{Spec: corev1.PodSpec{Resources: tt.pod, Containers: []corev1.Container{c}}}}
		var got []string
		for _, r := range []struct{ resource, divisor string }{{"limits.cpu", "1m"}, {"limits.memory", "1Mi"}} {
			v, err := tp.envValue(t.Context(), &tabCtr{spec: c}, envRefs{}, corev1.EnvVar{ValueFrom: &corev1.EnvVarSource{ResourceFieldRef: &corev1.ResourceFieldSelector{Resource: r.resource, Divisor: resource.MustParse(r.divisor)}}}, nil)
			if err != nil {
				t.Fatal(err)
			}
			got = append(got, *v)
		}
		if s := strings.Join(got, " "); s != tt.want {
			t.Errorf("%s: got %s, want %s", tt.name, s, tt.want)
		}
	}
}

// TestFileKeyBeforeStart: no container ran, so the env file is not there.
func TestFileKeyBeforeStart(t *testing.T) {
	tp := &tabPod{}
	for _, optional := range []bool{false, true} {
		v, err := tp.fileKey(t.Context(), &corev1.FileKeySelector{VolumeName: "work", Path: "env", Key: "A", Optional: &optional})
		if v != nil || (err == nil) != optional {
			t.Errorf("optional %v: %v, %v", optional, v, err)
		}
	}
	if v, found, err := parseEnvFile([]byte("# comment\nA='1'\nB='two\nlines'\n"), "B"); v != "two\nlines" || !found || err != nil {
		t.Errorf("B: %q, %v, %v", v, found, err)
	}
}

// All variables of one object come from one read of it.
func TestEnvReadsAnObjectOnce(t *testing.T) {
	secret := &corev1.Secret{ObjectMeta: metav1.ObjectMeta{Name: "db", Namespace: "default"}, Data: map[string][]byte{"user": []byte("joe"), "password": []byte("x")}}
	config := &corev1.ConfigMap{ObjectMeta: metav1.ObjectMeta{Name: "db", Namespace: "default"}, Data: map[string]string{"host": "pg"}}
	key := func(name, key string, optional bool) corev1.EnvVar {
		return corev1.EnvVar{Name: key, ValueFrom: &corev1.EnvVarSource{SecretKeyRef: &corev1.SecretKeySelector{
			LocalObjectReference: corev1.LocalObjectReference{Name: name}, Key: key, Optional: &optional,
		}}}
	}
	ref := corev1.LocalObjectReference{Name: "db"}
	c := corev1.Container{
		Name:    "main",
		EnvFrom: []corev1.EnvFromSource{{Prefix: "S_", SecretRef: &corev1.SecretEnvSource{LocalObjectReference: ref}}, {ConfigMapRef: &corev1.ConfigMapEnvSource{LocalObjectReference: ref}}},
		Env: []corev1.EnvVar{
			key("db", "user", false), key("db", "password", false), key("none", "a", true), key("none", "b", true),
			{Name: "HOST", ValueFrom: &corev1.EnvVarSource{ConfigMapKeyRef: &corev1.ConfigMapKeySelector{LocalObjectReference: ref, Key: "host"}}},
		},
	}
	cs := fake.NewClientset(secret, config)
	tp := &tabPod{n: &tabNode{cs: cs}, pod: &corev1.Pod{}, name: "web", namespace: "default"}
	env, err := tp.containerEnv(t.Context(), &tabCtr{spec: c}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if want := []string{"S_password=x", "S_user=joe", "host=pg", "user=joe", "password=x", "HOST=pg"}; !slices.Equal(env, want) {
		t.Errorf("got %q, want %q", env, want)
	}
	if n := len(cs.Actions()); n != 3 {
		t.Errorf("%d reads of 3 objects: %v", n, cs.Actions())
	}
}
