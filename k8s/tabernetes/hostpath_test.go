package main

import (
	"context"
	"testing"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/kubernetes/fake"
	"k8s.io/utils/ptr"
)

func TestHostPath(t *testing.T) {
	node := &corev1.Node{ObjectMeta: metav1.ObjectMeta{Name: "tab-1"}}
	node.Status.NodeInfo.MachineID = "id"
	tp := &tabPod{n: &tabNode{name: "tab-1", ip: "100.80.1.1", cs: fake.NewClientset(node)}}
	for _, tc := range []struct {
		path string
		kind corev1.HostPathType
		want hostEntry
		err  string
	}{
		{path: "/proc", want: hostEntry{link: "/proc"}},
		{path: "/sys/class/net/", kind: corev1.HostPathDirectory, want: hostEntry{link: "/sys/class/net"}},
		{path: "/sys/fs/cgroup/", kind: corev1.HostPathDirectory, want: hostEntry{dir: 0o755}},
		{path: "/processes", want: hostEntry{dir: 0o755}},
		{path: "/mnt/data", want: hostEntry{dir: 0o755}},
		{path: "/tmp/", want: hostEntry{dir: 0o1777}},
		{path: "/mnt/data", kind: corev1.HostPathDirectoryOrCreate, want: hostEntry{dir: 0o755}},
		{path: "/mnt/data", kind: corev1.HostPathDirectory, err: "hostPath /mnt/data doesn't exist"},
		{path: "/var/log", kind: corev1.HostPathDirectory, want: hostEntry{dir: 0o755}},
		{path: "/var/log", kind: corev1.HostPathFile, err: "hostPath type check failed: /var/log is not a file, it's a Directory"},
		{path: "/var/run/docker.sock", kind: corev1.HostPathSocket, err: "hostPath /var/run/docker.sock doesn't exist"},
		{path: "/etc/machine-id", kind: corev1.HostPathFile, want: hostEntry{file: []byte("id\n")}},
		{path: "/etc/hostname", want: hostEntry{file: []byte("tab-1\n")}},
		{path: "/etc/hosts", kind: corev1.HostPathFileOrCreate, want: hostEntry{file: []byte("127.0.0.1\tlocalhost\n::1\tlocalhost ip6-localhost ip6-loopback\n100.80.1.1\ttab-1\n")}},
		{path: "/etc/resolv.conf", kind: corev1.HostPathFile, want: hostEntry{file: []byte("nameserver " + nodeGateway + "\n")}},
		{path: "/etc/hostname", kind: corev1.HostPathDirectory, err: "hostPath type check failed: /etc/hostname is not a directory, it's a File"},
		{path: "/run/xtables.lock", kind: corev1.HostPathFileOrCreate, want: hostEntry{file: []byte{}}},
	} {
		got, err := tp.hostPath(context.Background(), &corev1.HostPathVolumeSource{Path: tc.path, Type: ptr.To(tc.kind)})
		if tc.err != "" {
			if err == nil || err.Error() != tc.err {
				t.Errorf("%s %s: %v, want %s", tc.path, tc.kind, err, tc.err)
			}
			continue
		}
		if err != nil || got.link != tc.want.link || got.dir != tc.want.dir || string(got.file) != string(tc.want.file) || (got.file == nil) != (tc.want.file == nil) {
			t.Errorf("%s %s: %+v %v, want %+v", tc.path, tc.kind, got, err, tc.want)
		}
	}
}

func TestHostPod(t *testing.T) {
	n := &tabNode{ip: "100.80.1.7", pods: map[types.UID]*tabPod{}}
	pod := func(uid types.UID, spec corev1.PodSpec) *vmPod {
		tp := &tabPod{n: n, spec: &spec}
		for _, c := range spec.Containers {
			tp.ctrs = append(tp.ctrs, &tabCtr{tp: tp, spec: c})
		}
		v := &vmPod{tp: tp}
		tp.w = v
		n.pods[uid] = tp
		return v
	}
	port := pod("port", corev1.PodSpec{Containers: []corev1.Container{{}, {Ports: []corev1.ContainerPort{{ContainerPort: 80, HostPort: 8080}}}}})
	local := pod("local", corev1.PodSpec{Containers: []corev1.Container{{Ports: []corev1.ContainerPort{
		{ContainerPort: 81, HostPort: 8081, HostIP: "127.0.0.1"}, {ContainerPort: 82, HostPort: 8082, HostIP: n.ip},
	}}}})
	host := pod("host", corev1.PodSpec{HostNetwork: true, Containers: []corev1.Container{{}}})
	n.pods["waits"] = &tabPod{n: n, spec: &corev1.PodSpec{HostNetwork: true}}

	sessionsMu.Lock()
	sessions["TestHostPod"] = &session{node: n}
	sessionsMu.Unlock()
	defer func() {
		sessionsMu.Lock()
		delete(sessions, "TestHostPod")
		sessionsMu.Unlock()
	}()
	for _, tc := range []struct {
		proto corev1.Protocol
		ip    string
		port  int
		want  *vmPod
		to    int
	}{
		{corev1.ProtocolTCP, n.ip, 8080, port, 80},
		{corev1.ProtocolTCP, n.ip, 9100, host, 9100},
		{corev1.ProtocolUDP, n.ip, 8080, host, 8080},
		{corev1.ProtocolTCP, n.ip, 8081, host, 8081},
		{corev1.ProtocolTCP, n.ip, 8082, local, 82},
		{corev1.ProtocolTCP, "100.80.1.8", 8080, nil, 0},
	} {
		if v, to := hostPod(tc.proto, tc.ip, tc.port); v != tc.want || to != tc.to {
			t.Errorf("%s %s:%d: %p %d, want %p %d", tc.proto, tc.ip, tc.port, v, to, tc.want, tc.to)
		}
	}
	if g := host.tp.gateway(); g != nodeGateway {
		t.Errorf("gateway %s", g)
	}
}
