package main

// containerd calls runc through the agent (as tabernetes-runc) when the node runs
// without --privileged. The wrapper adapts the call and executes the real runc.

import (
	"bytes"
	"encoding/json"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
)

const runcWrapper = "/usr/local/bin/tabernetes-runc"

func runRuncWrapper(args []string) {
	out := make([]string, 0, len(args)+2)
	done := false
	for i, a := range args {
		out = append(out, a)
		if done || (a != "create" && a != "run") {
			continue
		}
		done = true
		if seccompFiltered() {
			// Docker's default seccomp profile blocks keyctl and pivot_root.
			out = append(out, "--no-new-keyring", "--no-pivot")
		}
		if runningInUserNS() {
			if err := adaptBundle(bundleDir(args[i+1:]), "/proc/self/ns/pid"); err != nil {
				log.Printf("tabernetes-runc: %v", err)
			}
		}
	}
	runc, err := exec.LookPath("runc")
	if err != nil {
		log.Fatal(err)
	}
	log.Fatal(syscall.Exec(runc, append([]string{"runc"}, out...), os.Environ()))
}

// bundleDir finds the bundle in the arguments after "create" or "run".
func bundleDir(args []string) string {
	for i, a := range args {
		switch {
		case (a == "--bundle" || a == "-b") && i+1 < len(args):
			return args[i+1]
		case strings.HasPrefix(a, "--bundle="):
			return strings.TrimPrefix(a, "--bundle=")
		}
	}
	return "."
}

// adaptBundle changes the config.json of the bundle to what the kernel allows in
// the user namespace of the node. nodePID is the PID namespace of the node.
func adaptBundle(bundle, nodePID string) error {
	path := filepath.Join(bundle, "config.json")
	data, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.UseNumber() // keep large numbers like memory limits exact
	var spec map[string]any
	if err := dec.Decode(&spec); err != nil {
		return err
	}
	changed := readOnlySysfs(spec)
	if hostPID(spec, nodePID) {
		changed = bindProc(spec) || changed
	}
	if !changed {
		return nil
	}
	data, err = json.Marshal(spec)
	if err != nil {
		return err
	}
	return os.WriteFile(path, data, 0o644)
}

// readOnlySysfs adds "ro" to the sysfs mounts: Docker mounts the /sys of the
// node read-only, so in a user namespace the kernel allows no other ones.
func readOnlySysfs(spec map[string]any) bool {
	mounts, _ := spec["mounts"].([]any)
	changed := false
	for _, m := range mounts {
		mount, _ := m.(map[string]any)
		if mount["type"] != "sysfs" {
			continue
		}
		opts, _ := mount["options"].([]any)
		ro := false
		for i, o := range opts {
			switch o {
			case "ro":
				ro = true
			case "rw":
				opts[i] = "ro"
				ro = true
			}
		}
		if !ro {
			opts = append(opts, "ro")
		}
		mount["options"] = opts
		changed = true
	}
	return changed
}

// hostPID reports whether the container runs in the PID namespace of the node
// (hostPID, kubectl debug node). The sandbox of such a pod has no PID namespace
// in its spec, and its containers have the path of the one of the sandbox, which
// is that of the node. Docker made it outside of our user namespace, so runc may
// not join it. It is in there anyway: hostPID removes the entry.
func hostPID(spec map[string]any, nodePID string) bool {
	linux, _ := spec["linux"].(map[string]any)
	namespaces, _ := linux["namespaces"].([]any)
	for i, n := range namespaces {
		namespace, _ := n.(map[string]any)
		if namespace["type"] != "pid" {
			continue
		}
		path, _ := namespace["path"].(string)
		if path == "" {
			return false // a new one
		}
		joined, err := os.Stat(path)
		if err != nil {
			return false
		}
		node, err := os.Stat(nodePID)
		if err != nil || !os.SameFile(joined, node) {
			return false
		}
		linux["namespaces"] = append(namespaces[:i:i], namespaces[i+1:]...)
		return true
	}
	return true
}

// bindProc gives the container the /proc of the node: the kernel mounts a new
// one only for a PID namespace that belongs to our user namespace.
func bindProc(spec map[string]any) bool {
	mounts, _ := spec["mounts"].([]any)
	changed := false
	for _, m := range mounts {
		mount, _ := m.(map[string]any)
		if mount["type"] != "proc" {
			continue
		}
		mount["type"] = "bind"
		mount["source"] = "/proc"
		opts, _ := mount["options"].([]any)
		mount["options"] = append([]any{"rbind"}, opts...)
		changed = true
	}
	return changed
}

// runningInUserNS reports whether this process runs in a user namespace
// other than the initial one.
func runningInUserNS() bool {
	m, err := os.ReadFile("/proc/self/uid_map")
	if err != nil {
		return false
	}
	f := strings.Fields(string(m))
	return len(f) != 3 || f[0] != "0" || f[1] != "0" || f[2] != "4294967295"
}
