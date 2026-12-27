package main

import (
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	corev1 "k8s.io/api/core/v1"
	nodev1 "k8s.io/api/node/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes/fake"
	"k8s.io/utils/ptr"
)

func secured(pod *corev1.PodSecurityContext, sc *corev1.SecurityContext) *tabCtr {
	c := corev1.Container{Name: "c", SecurityContext: sc}
	tp := &tabPod{pod: &corev1.Pod{ObjectMeta: metav1.ObjectMeta{Name: "p", Namespace: "ns", UID: "u"}, Spec: corev1.PodSpec{SecurityContext: pod, Containers: []corev1.Container{c}}}}
	return &tabCtr{tp: tp, spec: c}
}

func TestCapabilities(t *testing.T) {
	without := func(all []string, names ...string) []string {
		return slices.DeleteFunc(slices.Clone(all), func(n string) bool { return slices.Contains(names, n) })
	}
	for name, tc := range map[string]struct {
		sc   *corev1.SecurityContext
		want []string // nil: all
	}{
		"default":           {nil, defaultCaps},
		"privileged":        {&corev1.SecurityContext{Privileged: ptr.To(true)}, nil},
		"add":               {&corev1.SecurityContext{Capabilities: &corev1.Capabilities{Add: []corev1.Capability{"NET_ADMIN", "CAP_SYS_TIME", "chown", "NO_SUCH"}}}, append(slices.Clone(defaultCaps), "NET_ADMIN", "SYS_TIME")},
		"drop":              {&corev1.SecurityContext{Capabilities: &corev1.Capabilities{Drop: []corev1.Capability{"KILL", "NET_RAW"}}}, without(defaultCaps, "KILL", "NET_RAW")},
		"restricted":        {&corev1.SecurityContext{Capabilities: &corev1.Capabilities{Drop: []corev1.Capability{"ALL"}, Add: []corev1.Capability{"NET_BIND_SERVICE"}}}, []string{"NET_BIND_SERVICE"}},
		"none":              {&corev1.SecurityContext{Capabilities: &corev1.Capabilities{Drop: []corev1.Capability{"ALL"}}}, []string{}},
		"all":               {&corev1.SecurityContext{Capabilities: &corev1.Capabilities{Add: []corev1.Capability{"ALL"}}}, nil},
		"all without a few": {&corev1.SecurityContext{Capabilities: &corev1.Capabilities{Add: []corev1.Capability{"ALL"}, Drop: []corev1.Capability{"SYS_ADMIN"}}}, without(capNames(allCaps), "SYS_ADMIN")},
	} {
		got, ok := secured(nil, tc.sc).capabilities()
		if ok != (tc.want != nil) || !slices.Equal(got, tc.want) {
			t.Errorf("%s: %v %v, want %v", name, got, ok, tc.want)
		}
	}
	if len(allCaps) != 41 {
		t.Errorf("%d capabilities", len(allCaps))
	}
}

func TestVerifyNonRoot(t *testing.T) {
	yes := &corev1.PodSecurityContext{RunAsNonRoot: ptr.To(true)}
	for _, tc := range []struct {
		pod   *corev1.PodSecurityContext
		sc    *corev1.SecurityContext
		image string
		want  string
	}{
		{nil, nil, "", ""},
		{yes, nil, "", "image will run as root"},
		{yes, nil, "0:5", "image will run as root"},
		{yes, nil, "nobody", "image has non-numeric user (nobody), cannot verify user is non-root (pod: \"p_ns(u)\", container: c)"},
		{yes, nil, "65532:65532", ""},
		{yes, nil, "-5", "invalid user id (-5)"},
		{yes, &corev1.SecurityContext{RunAsUser: ptr.To[int64](5)}, "", ""},
		{yes, &corev1.SecurityContext{RunAsUser: ptr.To[int64](0)}, "5", "container's runAsUser breaks non-root policy"},
		{yes, &corev1.SecurityContext{RunAsNonRoot: ptr.To(false)}, "", ""},
	} {
		err := secured(tc.pod, tc.sc).verifyNonRoot(tc.image)
		if (err == nil) != (tc.want == "") || err != nil && !strings.Contains(err.Error(), tc.want) {
			t.Errorf("image user %q: %v, want %q", tc.image, err, tc.want)
		}
	}
}

// The variables of the Services come last, and what the pod sets wins.
func TestServiceEnv(t *testing.T) {
	c := secured(nil, nil)
	c.spec.Env = []corev1.EnvVar{{Name: "URL", Value: "https://$(KUBERNETES_SERVICE_HOST)"}, {Name: "KUBERNETES_SERVICE_PORT", Value: "6443"}}
	c.tp.pod.Spec.EnableServiceLinks = ptr.To(false)
	links, err := c.tp.serviceEnv(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	env, err := c.tp.containerEnv(t.Context(), c, links)
	if err != nil {
		t.Fatal(err)
	}
	if len(env) != 9 || env[0] != "URL=https://"+kubernetesIP || env[1] != "KUBERNETES_SERVICE_PORT=6443" || !slices.Contains(env, "KUBERNETES_SERVICE_HOST="+kubernetesIP) || !slices.Contains(env, "KUBERNETES_PORT_443_TCP_PROTO=tcp") {
		t.Errorf("%q", env)
	}
}

func TestSysctls(t *testing.T) {
	tp := secured(&corev1.PodSecurityContext{Sysctls: []corev1.Sysctl{{Name: "net/ipv4/ip_unprivileged_port_start", Value: "80"}, {Name: "kernel.shm_rmid_forced", Value: "1"}}}, nil).tp
	if err := verifySysctls(tp.pod); err != nil {
		t.Error(err)
	}
	if got := tp.sysctls(); len(got) != 3 || got["net.ipv4.ip_unprivileged_port_start"] != "80" || got["kernel.shm_rmid_forced"] != "1" {
		t.Errorf("%v", got)
	}
	tp.pod.Spec.SecurityContext.Sysctls[1].Name = "kernel.msgmax"
	if err := verifySysctls(tp.pod); err == nil || err.Error() != `"kernel.msgmax" not allowlisted` {
		t.Error(err)
	}
}

// The status says which user a container got, and a pod may refuse the groups
// that the image has for it.
func TestContainerUser(t *testing.T) {
	pod := &corev1.Pod{ObjectMeta: metav1.ObjectMeta{Name: "p", Namespace: "default", UID: "1"}}
	pod.Spec = corev1.PodSpec{EnableServiceLinks: ptr.To(false), Containers: []corev1.Container{{Name: "c", Image: "a"}}}
	n, _ := fakeNode(t, pod)
	n.sync(pod)
	defer n.pods["1"].stop("", "")
	want := corev1.LinuxContainerUser{UID: 1000, GID: 0, SupplementalGroups: []int64{0, 10}}
	var got *corev1.ContainerUser
	for range 200 {
		time.Sleep(10 * time.Millisecond)
		p, err := n.cs.CoreV1().Pods("default").Get(t.Context(), "p", metav1.GetOptions{})
		if err != nil {
			t.Fatal(err)
		}
		if s := p.Status.ContainerStatuses; len(s) == 1 && s[0].State.Running != nil {
			got = s[0].User
			break
		}
	}
	if got == nil || !reflect.DeepEqual(*got.Linux, want) {
		t.Errorf("%+v, want %+v", got, want)
	}

	for policy, strict := range map[corev1.SupplementalGroupsPolicy]bool{"": false, corev1.SupplementalGroupsPolicyMerge: false, corev1.SupplementalGroupsPolicyStrict: true} {
		if got := secured(&corev1.PodSecurityContext{SupplementalGroupsPolicy: &policy}, nil).tp.strictGroups(); got != strict {
			t.Errorf("%q: %v", policy, got)
		}
	}
}

func TestRuntimeClass(t *testing.T) {
	cs := fake.NewClientset(
		&nodev1.RuntimeClass{ObjectMeta: metav1.ObjectMeta{Name: "default"}, Handler: "runc"},
		&nodev1.RuntimeClass{ObjectMeta: metav1.ObjectMeta{Name: "tab"}, Handler: "ctab"},
		&nodev1.RuntimeClass{ObjectMeta: metav1.ObjectMeta{Name: "gvisor"}, Handler: "runsc"},
	)
	for name, want := range map[string]string{
		"":        "",
		"default": "",
		"tab":     "",
		"gvisor":  `rpc error: code = Unknown desc = failed to get sandbox runtime: no runtime for "runsc" is configured`,
		"gone":    `runtimeclasses.node.k8s.io "gone" not found`,
	} {
		tp := secured(nil, nil).tp
		tp.n = &tabNode{cs: cs}
		tp.pod.Spec.RuntimeClassName = &name
		if got := tp.noRuntime(t.Context()); got != want {
			t.Errorf("%s: %q, want %q", name, got, want)
		}
	}
}
