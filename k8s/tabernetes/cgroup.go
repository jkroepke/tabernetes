package main

import (
	"fmt"
	"math"
	"slices"

	corev1 "k8s.io/api/core/v1"
)

// Programs, start scripts and the tutorials about resources read the limits of
// a container from /sys/fs/cgroup. The kernel of a pod has no cgroups: the VM
// is the limit for memory, and nothing limits the CPU. So each container gets
// a volume with the files that say what it may use, as in cgroup v2. The files
// that count what it uses (memory.current, cpu.stat) are not there.

const (
	cgroupRoot = "/sys/fs/cgroup"
	// sysfs has no directory for a mount on /sys/fs/cgroup without cgroups, so
	// the volume goes one level higher. What else is there (/sys/fs/tmpfs) is
	// for nobody in a pod.
	cgroupMount = "/sys/fs"
	cpuPeriod   = 100000 // µs, the default of the kernel and of the kubelet
)

// cgroupVolume names the volume for a container. No volume of a pod has a name
// with a dot in front.
func cgroupVolume(ctr string) string { return ".cgroup-" + ctr }

// cgroupFiles are the files of the volume for c, a container of spec.
func cgroupFiles(spec *corev1.PodSpec, c *corev1.Container) []vmFile {
	// a container without a limit may use as much as the pod
	limit := func(r corev1.ResourceName) (int64, bool) {
		q, ok := c.Resources.Limits[r]
		if !ok && spec.Resources != nil {
			q, ok = spec.Resources.Limits[r]
		}
		if r == corev1.ResourceCPU {
			return q.MilliValue(), ok && !q.IsZero()
		}
		return q.Value(), ok && !q.IsZero()
	}
	memory, cpu := "max", "max"
	if n, ok := limit(corev1.ResourceMemory); ok {
		memory = fmt.Sprint(n)
	}
	if n, ok := limit(corev1.ResourceCPU); ok {
		cpu = fmt.Sprint(max(n*cpuPeriod/1000, 1000))
	}
	request, ok := c.Resources.Requests[corev1.ResourceCPU]
	if !ok {
		request = c.Resources.Limits[corev1.ResourceCPU]
	}
	var files []vmFile
	for _, f := range [][2]string{
		{"cgroup.controllers", "cpu memory pids"},
		{"cpu.max", fmt.Sprint(cpu, " ", cpuPeriod)},
		{"cpu.weight", fmt.Sprint(cpuWeight(request.MilliValue()))},
		{"memory.high", "max"},
		{"memory.low", "0"},
		{"memory.max", memory},
		{"memory.min", "0"},
		{"memory.swap.max", "0"},
		{"pids.max", "max"},
	} {
		files = append(files, vmFile{path: "cgroup/" + f[0], fileAttr: fileAttr{mode: 0o444}, data: []byte(f[1] + "\n")})
	}
	return files
}

// cpuWeight is cpu.weight for a request of milli CPUs: the kubelet makes
// cpu.shares of it (MilliCPUToShares), and runc cpu.weight of those
// (ConvertCPUSharesToCgroupV2Value).
func cpuWeight(milli int64) int64 {
	shares := milli * 1024 / 1000
	switch {
	case shares <= 2:
		return 1
	case shares >= 262144:
		return 10000
	}
	l := math.Log2(float64(shares))
	return int64(math.Ceil(math.Pow(10, (l*l+125*l)/612-7.0/34)))
}

// showLimits updates the files of the containers of v after a resize.
func (tp *tabPod) showLimits(v *vmPod) {
	tp.mu.Lock()
	changed := map[string]vmVolume{}
	for _, c := range tp.ctrs {
		name := cgroupVolume(c.spec.Name)
		old, ok := tp.files[name]
		if now := cgroupFiles(tp.spec, &c.spec); ok && !slices.EqualFunc(old, now, vmFile.equal) {
			tp.files[name], changed[name] = now, vmVolume{files: now}
		}
	}
	tp.mu.Unlock()
	for name, vol := range changed {
		v.update(name, vol)
	}
}
