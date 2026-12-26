package main

import (
	"fmt"
	"math"
	"slices"
	"strconv"
	"strings"
	"syscall/js"

	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/util/validation"
	utilsysctl "k8s.io/component-helpers/node/util/sysctl"
	"k8s.io/kubernetes/pkg/kubelet/util/format"
	"k8s.io/kubernetes/pkg/securitycontext"
	"k8s.io/utils/ptr"
)

// The security context of a container, as the kubelet and containerd turn it
// into what runc gets. init (wasmkernel/init) applies it.

// defaultCaps are the capabilities of a container that asks for none
// (defaultUnixCaps of containerd).
var defaultCaps = []string{
	"CHOWN", "DAC_OVERRIDE", "FSETID", "FOWNER", "MKNOD", "NET_RAW", "SETGID", "SETUID", "SETFCAP", "SETPCAP",
	"NET_BIND_SERVICE", "SYS_CHROOT", "KILL", "AUDIT_WRITE",
}

func (c *tabCtr) security() *corev1.SecurityContext {
	return securitycontext.DetermineEffectiveSecurityContext(c.tp.pod, &c.spec)
}

// capabilities are the ones of c, or all for ok == false.
func (c *tabCtr) capabilities() (caps []string, ok bool) {
	sc := c.security()
	if ptr.Deref(sc.Privileged, false) {
		return nil, false
	}
	var add, drop []string
	if sc.Capabilities != nil {
		add, drop = capNames(sc.Capabilities.Add), capNames(sc.Capabilities.Drop)
	}
	if slices.Contains(add, "ALL") {
		if len(drop) == 0 {
			return nil, false
		}
		caps = capNames(allCaps)
	} else {
		caps = slices.Clone(defaultCaps)
	}
	if slices.Contains(drop, "ALL") {
		caps = nil
	}
	for _, name := range add {
		if name != "ALL" && slices.Contains(allCaps, corev1.Capability(name)) && !slices.Contains(caps, name) {
			caps = append(caps, name)
		}
	}
	return slices.DeleteFunc(caps, func(name string) bool { return slices.Contains(drop, name) }), true
}

// allCaps are the ones of Linux.
var allCaps = []corev1.Capability{
	"CHOWN", "DAC_OVERRIDE", "DAC_READ_SEARCH", "FOWNER", "FSETID", "KILL", "SETGID", "SETUID", "SETPCAP", "LINUX_IMMUTABLE",
	"NET_BIND_SERVICE", "NET_BROADCAST", "NET_ADMIN", "NET_RAW", "IPC_LOCK", "IPC_OWNER", "SYS_MODULE", "SYS_RAWIO", "SYS_CHROOT",
	"SYS_PTRACE", "SYS_PACCT", "SYS_ADMIN", "SYS_BOOT", "SYS_NICE", "SYS_RESOURCE", "SYS_TIME", "SYS_TTY_CONFIG", "MKNOD", "LEASE",
	"AUDIT_WRITE", "AUDIT_CONTROL", "SETFCAP", "MAC_OVERRIDE", "MAC_ADMIN", "SYSLOG", "WAKE_ALARM", "BLOCK_SUSPEND", "AUDIT_READ",
	"PERFMON", "BPF", "CHECKPOINT_RESTORE",
}

func capNames(l []corev1.Capability) []string {
	out := make([]string, len(l))
	for i, c := range l {
		out[i] = strings.TrimPrefix(strings.ToUpper(string(c)), "CAP_")
	}
	return out
}

// safeSysctls are the ones that the kubelet allows without a setting of the
// node (pkg/kubelet/sysctl/safe_sysctls.go).
var safeSysctls = []string{
	"kernel.shm_rmid_forced", "net.ipv4.ip_local_port_range", "net.ipv4.tcp_syncookies", "net.ipv4.ping_group_range",
	"net.ipv4.ip_unprivileged_port_start", "net.ipv4.ip_local_reserved_ports", "net.ipv4.tcp_keepalive_time",
	"net.ipv4.tcp_fin_timeout", "net.ipv4.tcp_keepalive_intvl", "net.ipv4.tcp_keepalive_probes", "net.ipv4.tcp_rmem",
	"net.ipv4.tcp_wmem", "net.ipv4.tcp_slow_start_after_idle", "net.ipv4.tcp_notsent_lowat",
}

func verifySysctls(pod *corev1.Pod) error {
	if pod.Spec.SecurityContext == nil {
		return nil
	}
	for _, s := range pod.Spec.SecurityContext.Sysctls {
		if name := utilsysctl.NormalizeName(s.Name); !slices.Contains(safeSysctls, name) {
			return fmt.Errorf("%q not allowlisted", name)
		}
	}
	return nil
}

// sysctls are the ones of the pod, and the defaults of containerd: without
// root, a program may listen on a port below 1024 and ping.
func (tp *tabPod) sysctls() map[string]any {
	out := map[string]any{"net.ipv4.ip_unprivileged_port_start": "0", "net.ipv4.ping_group_range": "0 2147483647"}
	if sc := tp.pod.Spec.SecurityContext; sc != nil {
		for _, s := range sc.Sysctls {
			out[utilsysctl.NormalizeName(s.Name)] = s.Value
		}
	}
	return out
}

// sandboxHostname is what hostname(1) prints: the name of the pod, or with
// setHostnameAsFQDN the one that the cluster DNS knows.
func (tp *tabPod) sandboxHostname() string {
	if ptr.Deref(tp.pod.Spec.SetHostnameAsFQDN, false) && tp.pod.Spec.Subdomain != "" {
		return tp.hostname + "." + tp.pod.Spec.Subdomain + "." + tp.namespace + ".svc." + clusterDomain
	}
	return tp.hostname
}

// groups are the supplemental groups of the containers of the pod.
func (tp *tabPod) groups() []int64 {
	sc := tp.pod.Spec.SecurityContext
	if sc == nil {
		return nil
	}
	groups := slices.Clone(sc.SupplementalGroups)
	if sc.FSGroup != nil {
		groups = append(groups, *sc.FSGroup)
	}
	return groups
}

// strictGroups tells whether the groups that the image has for a user in its
// /etc/group do not count.
func (tp *tabPod) strictGroups() bool {
	sc := tp.pod.Spec.SecurityContext
	return sc != nil && ptr.Deref(sc.SupplementalGroupsPolicy, corev1.SupplementalGroupsPolicyMerge) == corev1.SupplementalGroupsPolicyStrict
}

// containerUser is what init says about the first process of a container.
func containerUser(v js.Value) *corev1.ContainerUser {
	if v.Type() != js.TypeObject {
		return nil
	}
	u := &corev1.LinuxContainerUser{UID: int64(v.Get("uid").Float()), GID: int64(v.Get("gid").Float())}
	groups := v.Get("groups")
	for i := range groups.Length() {
		u.SupplementalGroups = append(u.SupplementalGroups, int64(groups.Index(i).Float()))
	}
	return &corev1.ContainerUser{Linux: u}
}

// needsImageUser tells whether runAsNonRoot depends on the user of the image.
func (c *tabCtr) needsImageUser() bool {
	sc := c.security()
	return ptr.Deref(sc.RunAsNonRoot, false) && sc.RunAsUser == nil
}

// verifyNonRoot is verifyRunAsNonRoot of the kubelet
// (pkg/kubelet/kuberuntime/security_context_others.go); image is the user in
// the config of the image.
func (c *tabCtr) verifyNonRoot(image string) error {
	sc, pod := c.security(), format.Pod(c.tp.pod)
	switch {
	case !ptr.Deref(sc.RunAsNonRoot, false):
		return nil
	case sc.RunAsUser != nil && *sc.RunAsUser == 0:
		return fmt.Errorf("container's runAsUser breaks non-root policy (pod: %q, container: %s)", pod, c.spec.Name)
	case sc.RunAsUser != nil:
		return nil
	}
	user, _, _ := strings.Cut(image, ":")
	uid, err := strconv.ParseInt(user, 10, 64)
	switch {
	case user != "" && err != nil:
		return fmt.Errorf("container has runAsNonRoot and image has non-numeric user (%s), cannot verify user is non-root (pod: %q, container: %s)", user, pod, c.spec.Name)
	case uid == 0:
		return fmt.Errorf("container has runAsNonRoot and image will run as root (pod: %q, container: %s)", pod, c.spec.Name)
	}
	if errs := validation.IsValidUserID(uid); len(errs) > 0 {
		return fmt.Errorf("container has runAsNonRoot and image has an invalid user id (%d). (Must be 1-(%d)): %s (pod: %q, container: %s)", uid, math.MaxInt32, strings.Join(errs, "; "), pod, c.spec.Name)
	}
	return nil
}
