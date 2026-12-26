package main

import (
	"context"
	"fmt"
	"path"
	"slices"
	"strings"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/utils/ptr"
)

// A tab node has no file system that its pods could share: every pod has its
// own VM. So a hostPath is what an agent on a node can work with: /proc, /sys
// and /dev are those of the VM, a few files of a node are there, and any other
// directory is empty and belongs to the pod alone. A PersistentVolume with a
// hostPath keeps its files, like those of the StorageClass (claimVolume).

// hostEntry is what a hostPath shows: a path of the VM, a file or a directory.
type hostEntry struct {
	link string
	file []byte
	dir  int // its permissions
}

// hostName is the name of the entry in the directory of the volume.
const hostName = "host"

// hostDirs are the directories that every node has, for the type Directory.
var hostDirs = []string{
	"/", "/bin", "/boot", "/etc", "/etc/kubernetes", "/etc/ssl/certs", "/home", "/lib", "/mnt", "/opt", "/root", "/run", "/sbin", "/srv", cgroupRoot, "/tmp",
	"/usr", "/usr/bin", "/usr/lib", "/usr/local", "/usr/share", "/var", "/var/lib", "/var/lib/kubelet", "/var/lib/kubelet/pods", "/var/log", "/var/log/pods",
	"/var/run", "/var/tmp",
}

// ofVM tells whether the VM of the pod has the path. Its kernel has no cgroups.
func ofVM(p string) bool {
	if p == cgroupRoot || strings.HasPrefix(p, cgroupRoot+"/") {
		return false
	}
	return slices.ContainsFunc([]string{"/proc", "/sys", "/dev"}, func(d string) bool { return p == d || strings.HasPrefix(p, d+"/") })
}

// hostPath resolves a hostPath volume, with the checks and errors of the
// kubelet (pkg/volume/hostpath).
func (tp *tabPod) hostPath(ctx context.Context, s *corev1.HostPathVolumeSource) (*hostEntry, error) {
	p, kind := path.Clean("/"+s.Path), ptr.Deref(s.Type, corev1.HostPathUnset)
	if ofVM(p) {
		return &hostEntry{link: p}, nil
	}
	mismatch := func(want, is string) error {
		return fmt.Errorf("hostPath type check failed: %s is not a %s, it's a %s", p, want, is)
	}
	file, err := tp.n.hostFile(ctx, p)
	switch {
	case err != nil:
		return nil, err
	case file != nil && (kind == corev1.HostPathDirectory || kind == corev1.HostPathDirectoryOrCreate):
		return nil, mismatch("directory", string(corev1.HostPathFile))
	case file != nil && kind != corev1.HostPathUnset && kind != corev1.HostPathFile && kind != corev1.HostPathFileOrCreate:
		return nil, mismatch(string(kind), string(corev1.HostPathFile))
	case file != nil:
		return &hostEntry{file: file}, nil
	}
	isDir, dir := slices.Contains(hostDirs, p), &hostEntry{dir: 0o755}
	if p == "/tmp" || p == "/var/tmp" {
		dir.dir = 0o1777
	}
	switch kind {
	case corev1.HostPathUnset, corev1.HostPathDirectoryOrCreate:
		return dir, nil
	case corev1.HostPathDirectory:
		if isDir {
			return dir, nil
		}
	case corev1.HostPathFile, corev1.HostPathFileOrCreate:
		if isDir {
			return nil, mismatch("file", string(corev1.HostPathDirectory))
		}
		if kind == corev1.HostPathFileOrCreate {
			return &hostEntry{file: []byte{}}, nil
		}
	}
	return nil, fmt.Errorf("hostPath %s doesn't exist", p)
}

// hostFiles are the files of hostFile.
var hostFiles = []string{"/etc/hostname", "/etc/hosts", "/etc/machine-id", "/etc/resolv.conf"}

// hostFile returns a file of the node, or nil.
func (n *tabNode) hostFile(ctx context.Context, p string) ([]byte, error) {
	switch p {
	case "/etc/hostname":
		return []byte(n.name + "\n"), nil
	case "/etc/hosts":
		return []byte(n.hostsFile()), nil
	case "/etc/resolv.conf":
		return []byte("nameserver " + nodeGateway + "\n"), nil
	case "/etc/machine-id":
		node, err := n.cs.CoreV1().Nodes().Get(ctx, n.name, metav1.GetOptions{})
		if err != nil {
			return nil, err
		}
		return []byte(node.Status.NodeInfo.MachineID + "\n"), nil
	}
	return nil, nil
}

// emptyHostPaths lists the volumes of the pod that would show files of the
// node on another one.
func emptyHostPaths(pod *corev1.Pod) []string {
	var out []string
	for _, v := range pod.Spec.Volumes {
		if h := v.HostPath; h != nil && !ofVM(path.Clean("/"+h.Path)) && !slices.Contains(hostFiles, path.Clean("/"+h.Path)) {
			out = append(out, v.Name)
		}
	}
	return out
}
