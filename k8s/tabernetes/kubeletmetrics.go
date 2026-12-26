package main

import (
	"bytes"
	"cmp"
	"encoding/json"
	"fmt"
	"maps"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/component-base/version"
	statsapi "k8s.io/kubelet/pkg/apis/stats/v1alpha1"
	"k8s.io/kubernetes/pkg/apis/core/v1/helper/qos"
	"k8s.io/utils/ptr"
)

// The other endpoints of the kubelet that monitoring reads: /metrics,
// /metrics/cadvisor and /metrics/probes for Prometheus, /stats/summary and
// /pods for agents. They have what a tab knows, with the names, labels and help
// texts of the kubelet and of cAdvisor, so that the usual dashboards and alerts
// work. Metrics about the inside of a kubelet are not there.

// counters are the metrics that count events. The kubelet of a tab keeps them
// from its start, by metric and labels.
type counters struct {
	mu sync.Mutex
	m  map[string]map[string]uint64
}

func (c *counters) inc(metric, labels string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.m == nil {
		c.m = map[string]map[string]uint64{}
	}
	if c.m[metric] == nil {
		c.m[metric] = map[string]uint64{}
	}
	c.m[metric][labels]++
}

// forget drops the series with that label.
func (c *counters) forget(metric, label string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	maps.DeleteFunc(c.m[metric], func(labels string, _ uint64) bool { return strings.Contains(labels, label) })
}

// metricText is the text format of Prometheus.
type metricText struct{ bytes.Buffer }

func (b *metricText) family(name, kind, help string) {
	fmt.Fprintf(b, "# HELP %s %s\n# TYPE %s %s\n", name, help, name, kind)
}

func (b *metricText) sample(name, labels string, v float64, at time.Time) {
	if labels != "" {
		labels = "{" + labels + "}"
	}
	fmt.Fprintf(b, "%s%s %s", name, labels, strconv.FormatFloat(v, 'g', -1, 64))
	if !at.IsZero() {
		fmt.Fprintf(b, " %d", at.UnixMilli())
	}
	b.WriteByte('\n')
}

func (b *metricText) counter(c *counters, name, help string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if len(c.m[name]) == 0 {
		return
	}
	b.family(name, "counter", help)
	for _, labels := range slices.Sorted(maps.Keys(c.m[name])) {
		b.sample(name, labels, float64(c.m[name][labels]), time.Time{})
	}
}

func (b *metricText) serve(w http.ResponseWriter) {
	w.Header().Set("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
	w.Write(b.Bytes())
}

// series makes the labels of a series of names and values.
func series(kv ...string) string {
	var b strings.Builder
	for i := 0; i < len(kv); i += 2 {
		if i > 0 {
			b.WriteByte(',')
		}
		fmt.Fprintf(&b, "%s=%q", kv[i], kv[i+1])
	}
	return b.String()
}

func (n *tabNode) allPods() []*tabPod {
	n.mu.Lock()
	defer n.mu.Unlock()
	return slices.Collect(maps.Values(n.pods))
}

var containerTypes = map[ctrKind]string{ctrRegular: "container", ctrInit: "init_container", ctrEphemeral: "ephemeral_container"}

const (
	startedPods          = "kubelet_started_pods_total"
	startedContainers    = "kubelet_started_containers_total"
	terminatedContainers = "kubelet_terminated_containers_total"
	probeTotal           = "prober_probe_total"
)

// serveMetrics has the metrics of the kubelet itself (pkg/kubelet/metrics).
func (n *tabNode) serveMetrics(w http.ResponseWriter, r *http.Request) {
	all := n.stats(r.Context())
	pods, states := 0, map[string]int{}
	for _, tp := range n.allPods() {
		tp.mu.Lock()
		if tp.w != nil && tp.phase == corev1.PodRunning {
			pods++
		}
		for _, c := range tp.ctrs {
			switch s := c.status.State; {
			case s.Running != nil:
				states["running"]++
			case s.Terminated != nil:
				states["exited"]++
			}
		}
		tp.mu.Unlock()
	}
	var b metricText
	b.family("kubelet_node_name", "gauge", "[ALPHA] The node's name. The count is always 1.")
	b.sample("kubelet_node_name", series("node", n.name), 1, time.Time{})
	b.family("kubelet_running_pods", "gauge", "[ALPHA] Number of pods that have a running pod sandbox")
	b.sample("kubelet_running_pods", "", float64(pods), time.Time{})
	if len(states) > 0 {
		b.family("kubelet_running_containers", "gauge", "[ALPHA] Number of containers currently running")
		for _, s := range slices.Sorted(maps.Keys(states)) {
			b.sample("kubelet_running_containers", series("container_state", s), float64(states[s]), time.Time{})
		}
	}
	b.counter(&n.counts, startedPods, "[ALPHA] Cumulative number of pods started")
	b.counter(&n.counts, startedContainers, "[ALPHA] Cumulative number of containers started")
	b.counter(&n.counts, terminatedContainers, "[ALPHA] Cumulative number of container terminations.")
	b.counter(&n.counts, evictions, "[ALPHA] Cumulative number of pod evictions by eviction signal")
	b.volumes(all)
	v := version.Get()
	b.family("kubernetes_build_info", "gauge", "[ALPHA] A metric with a constant '1' value labeled by major, minor, git version, git commit, git tree state, build date, Go version, and compiler from which Kubernetes was built, and platform on which it is running.")
	b.sample("kubernetes_build_info", series("build_date", v.BuildDate, "compiler", v.Compiler, "git_commit", v.GitCommit, "git_tree_state", v.GitTreeState,
		"git_version", v.GitVersion, "go_version", v.GoVersion, "major", v.Major, "minor", v.Minor, "platform", v.Platform), 1, time.Time{})
	b.serve(w)
}

// claims has the claims of the volumes of a pod, by the name of the volume.
func claims(pod *corev1.Pod) map[string]string {
	out := map[string]string{}
	for _, v := range pod.Spec.Volumes {
		if v.PersistentVolumeClaim != nil {
			out[v.Name] = v.PersistentVolumeClaim.ClaimName
		} else if v.Ephemeral != nil {
			out[v.Name] = pod.Name + "-" + v.Name
		}
	}
	return out
}

func inMemory(pod *corev1.Pod, volume string) bool {
	return slices.ContainsFunc(pod.Spec.Volumes, func(v corev1.Volume) bool {
		return v.Name == volume && v.EmptyDir != nil && v.EmptyDir.Medium == corev1.StorageMediumMemory
	})
}

// volumes has the volumes with a claim (metrics/collectors/volume_stats.go).
func (b *metricText) volumes(all []podStats) {
	for _, m := range []struct {
		name, help string
		value      func(volUsage) uint64
	}{
		{"available_bytes", "Number of available bytes in the volume", func(v volUsage) uint64 { return v.available }},
		{"capacity_bytes", "Capacity in bytes of the volume", func(v volUsage) uint64 { return v.bytes }},
		{"inodes", "Maximum number of inodes in the volume", func(v volUsage) uint64 { return v.inodes }},
		{"inodes_free", "Number of free inodes in the volume", func(v volUsage) uint64 { return v.inodesAvail }},
		{"inodes_used", "Number of used inodes in the volume", func(v volUsage) uint64 { return v.inodes - v.inodesAvail }},
		{"used_bytes", "Number of used bytes in the volume", func(v volUsage) uint64 { return v.bytes - v.available }},
	} {
		name, seen := "kubelet_volume_stats_"+m.name, map[string]bool{}
		for _, p := range all {
			byName := claims(p.pod)
			for _, v := range p.vols {
				l := series("namespace", p.namespace, "persistentvolumeclaim", byName[v.name])
				if byName[v.name] == "" || seen[l] {
					continue
				}
				if len(seen) == 0 {
					b.family(name, "gauge", "[ALPHA] "+m.help)
				}
				seen[l] = true
				b.sample(name, l, float64(m.value(v)), time.Time{})
			}
		}
	}
}

func (n *tabNode) serveProbeMetrics(w http.ResponseWriter, _ *http.Request) {
	var b metricText
	b.counter(&n.counts, probeTotal, "[BETA] Cumulative number of a liveness, readiness or startup probe for a container by result.")
	b.serve(w)
}

// serveCAdvisor has what cAdvisor says of the containers, the pods and the node.
func (n *tabNode) serveCAdvisor(w http.ResponseWriter, r *http.Request) {
	all := n.stats(r.Context())
	capacity := n.capacity()
	b := cadvisorMetrics(all, n.cpu.add(containersOf(all)), capacity.Cpu().Value(), capacity.Memory().Value(), time.Now())
	b.serve(w)
}

// podSandboxImage is the image of the container that has the network of a pod
// on other nodes. The dashboards look for the network of a pod there.
const podSandboxImage = "registry.k8s.io/pause:3.10.2"

// podCgroup is the cgroup of a pod on other nodes, the ID of its series.
func podCgroup(pod *corev1.Pod) string {
	if class := qos.GetPodQOS(pod); class != corev1.PodQOSGuaranteed {
		return "/kubepods/" + strings.ToLower(string(class)) + "/pod" + string(pod.UID)
	}
	return "/kubepods/pod" + string(pod.UID)
}

func cadvisorMetrics(all []podStats, nodeCPU time.Duration, cpus, memory int64, now time.Time) *metricText {
	type row struct {
		labels string
		usage
		started, at time.Time
		resources   *corev1.ResourceRequirements // of a container
	}
	id := func(id, container, image, name, namespace, pod string) string {
		return series("container", container, "id", id, "image", image, "name", name, "namespace", namespace, "pod", pod)
	}
	node := row{labels: id("/", "", "", "", "", ""), usage: usage{cpu: nodeCPU}, at: now}
	var rows []row
	for _, p := range all {
		sum := row{labels: id(podCgroup(p.pod), "", "", "", p.namespace, p.name), started: p.started, at: p.at}
		for _, c := range p.ctrs {
			rows = append(rows, row{id(podCgroup(p.pod)+"/"+c.id, c.name, c.image, c.id, p.namespace, p.name), c.usage, c.started, c.at, &c.resources})
			sum.cpu += c.cpu
			sum.memory += c.memory
		}
		node.memory += sum.memory
		rows = append(rows, sum)
	}
	rows = append(rows, node)

	b := &metricText{}
	gauge := func(name, help string, value func(row) (float64, bool)) {
		head := false
		for _, r := range rows {
			v, ok := value(r)
			if !ok {
				continue
			}
			if !head {
				b.family(name, "gauge", help)
				head = true
			}
			b.sample(name, r.labels, v, r.at)
		}
	}
	seconds := func(t time.Time) float64 { return float64(t.Unix()) }
	bytesOf := func(r row) (float64, bool) { return float64(r.memory), true }
	none := func(row) (float64, bool) { return 0, true }

	b.family("container_cpu_usage_seconds_total", "counter", "Cumulative cpu time consumed in seconds.")
	for _, r := range rows {
		b.sample("container_cpu_usage_seconds_total", strings.Replace(r.labels, ",", `,cpu="total",`, 1), r.cpu.Seconds(), r.at)
	}
	gauge("container_last_seen", "Last time a container was seen by the exporter", func(r row) (float64, bool) { return seconds(r.at), true })
	gauge("container_memory_cache", "Number of bytes of page cache memory.", none)
	gauge("container_memory_rss", "Size of RSS in bytes.", bytesOf)
	gauge("container_memory_swap", "Container swap usage in bytes.", none)
	gauge("container_memory_usage_bytes", "Current memory usage in bytes, including all memory regardless of when it was accessed", bytesOf)
	gauge("container_memory_working_set_bytes", "Current working set in bytes.", bytesOf)
	for i, m := range [][2]string{{"bytes_total", "bytes "}, {"packets_total", "packets "}, {"errors_total", "errors encountered while "}, {"packets_dropped_total", "packets dropped while "}} {
		for _, dir := range []struct {
			name, done, doing string
			value             func(*netUsage) uint64
		}{
			{"receive", "received", "receiving", func(n *netUsage) uint64 { return n.rx[i] }},
			{"transmit", "transmitted", "transmitting", func(n *netUsage) uint64 { return n.tx[i] }},
		} {
			name, what, head := "container_network_"+dir.name+"_"+m[0], dir.done, false
			if i >= 2 {
				what = dir.doing
			}
			for _, p := range all {
				if p.net == nil {
					continue
				}
				if !head {
					b.family(name, "counter", "Cumulative count of "+m[1]+what)
					head = true
				}
				sandbox := containerID(p.uid, "", 0)
				b.sample(name, series("container", "", "id", podCgroup(p.pod)+"/"+sandbox, "image", podSandboxImage, "interface", "eth0", "name", sandbox, "namespace", p.namespace, "pod", p.name), float64(dir.value(p.net)), p.at)
			}
		}
	}
	limit := func(r row, name corev1.ResourceName) (int64, bool) {
		if r.resources == nil {
			return 0, false
		}
		q, ok := r.resources.Limits[name]
		if name == corev1.ResourceCPU {
			return q.MilliValue(), ok && !q.IsZero()
		}
		return q.Value(), true // 0: no limit
	}
	gauge("container_spec_cpu_period", "CPU period of the container.", func(r row) (float64, bool) {
		_, ok := limit(r, corev1.ResourceCPU)
		return cpuPeriod, ok
	})
	gauge("container_spec_cpu_quota", "CPU quota of the container.", func(r row) (float64, bool) {
		milli, ok := limit(r, corev1.ResourceCPU)
		return float64(milli * cpuPeriod / 1000), ok
	})
	gauge("container_spec_cpu_shares", "CPU share of the container.", func(r row) (float64, bool) {
		if r.resources == nil {
			return 0, false
		}
		request, ok := r.resources.Requests[corev1.ResourceCPU]
		if !ok {
			request = r.resources.Limits[corev1.ResourceCPU]
		}
		return float64(max(request.MilliValue()*1024/1000, 2)), true
	})
	gauge("container_spec_memory_limit_bytes", "Memory limit for the container.", func(r row) (float64, bool) {
		n, ok := limit(r, corev1.ResourceMemory)
		return float64(n), ok
	})
	gauge("container_start_time_seconds", "Start time of the container since unix epoch in seconds.", func(r row) (float64, bool) {
		return seconds(r.started), !r.started.IsZero()
	})
	b.family("machine_cpu_cores", "gauge", "Number of logical CPU cores.")
	b.sample("machine_cpu_cores", "", float64(cpus), time.Time{})
	b.family("machine_memory_bytes", "gauge", "Amount of memory installed on the machine.")
	b.sample("machine_memory_bytes", "", float64(memory), time.Time{})
	return b
}

// serveSummary answers as the kubelet does (pkg/kubelet/server/stats).
func (n *tabNode) serveSummary(w http.ResponseWriter, r *http.Request) {
	all := n.stats(r.Context())
	capacity := n.capacity()
	writeKubeletJSON(w, summary(n.name, all, n.cpu.add(containersOf(all)), capacity.Memory().Value(), time.Now()))
}

func summary(node string, all []podStats, nodeCPU time.Duration, memory int64, now time.Time) *statsapi.Summary {
	use := func(u usage, limit int64, at time.Time) (*statsapi.CPUStats, *statsapi.MemoryStats) {
		m := &statsapi.MemoryStats{Time: metav1.NewTime(at), UsageBytes: ptr.To(uint64(u.memory)), WorkingSetBytes: ptr.To(uint64(u.memory)), RSSBytes: ptr.To(uint64(u.memory))}
		if limit > 0 {
			m.AvailableBytes = ptr.To(uint64(max(limit-u.memory, 0)))
		}
		return &statsapi.CPUStats{Time: metav1.NewTime(at), UsageCoreNanoSeconds: ptr.To(uint64(u.cpu))}, m
	}
	s := &statsapi.Summary{Node: statsapi.NodeStats{NodeName: node}, Pods: []statsapi.PodStats{}}
	total := usage{cpu: nodeCPU}
	for _, p := range all {
		out := statsapi.PodStats{PodRef: statsapi.PodReference{Name: p.name, Namespace: p.namespace, UID: string(p.uid)}, StartTime: metav1.NewTime(p.started), Containers: []statsapi.ContainerStats{}}
		var sum usage
		for _, c := range p.ctrs {
			cpu, mem := use(c.usage, c.resources.Limits.Memory().Value(), c.at)
			out.Containers = append(out.Containers, statsapi.ContainerStats{Name: c.name, StartTime: metav1.NewTime(c.started), CPU: cpu, Memory: mem})
			sum.cpu += c.cpu
			sum.memory += c.memory
		}
		total.memory += sum.memory
		out.CPU, out.Memory = use(sum, 0, p.at)
		if p.net != nil {
			eth := statsapi.InterfaceStats{Name: "eth0", RxBytes: &p.net.rx[0], RxErrors: &p.net.rx[2], TxBytes: &p.net.tx[0], TxErrors: &p.net.tx[2]}
			out.Network = &statsapi.NetworkStats{Time: metav1.NewTime(p.at), InterfaceStats: eth, Interfaces: []statsapi.InterfaceStats{eth}}
		}
		// The other volumes share the file system of the pod, and nobody counts
		// their files. A local volume on a node has the numbers of its disk, too.
		byName := claims(p.pod)
		for _, v := range p.vols {
			if byName[v.name] == "" && !inMemory(p.pod, v.name) {
				continue
			}
			vol := statsapi.VolumeStats{Name: v.name, FsStats: statsapi.FsStats{Time: metav1.NewTime(p.at), AvailableBytes: ptr.To(v.available), CapacityBytes: ptr.To(v.bytes), UsedBytes: ptr.To(v.bytes - v.available),
				InodesFree: ptr.To(v.inodesAvail), Inodes: ptr.To(v.inodes), InodesUsed: ptr.To(v.inodes - v.inodesAvail)}}
			if claim := byName[v.name]; claim != "" {
				vol.PVCRef = &statsapi.PVCReference{Name: claim, Namespace: p.namespace}
			}
			out.VolumeStats = append(out.VolumeStats, vol)
		}
		s.Pods = append(s.Pods, out)
	}
	s.Node.CPU, s.Node.Memory = use(total, memory, now)
	return s
}

func (n *tabNode) servePods(w http.ResponseWriter, _ *http.Request) {
	list := corev1.PodList{TypeMeta: metav1.TypeMeta{Kind: "PodList", APIVersion: "v1"}, Items: []corev1.Pod{}}
	for _, tp := range n.allPods() {
		pod := tp.pod.DeepCopy()
		tp.apply(pod)
		list.Items = append(list.Items, *pod)
	}
	slices.SortFunc(list.Items, func(a, b corev1.Pod) int {
		return cmp.Or(strings.Compare(a.Namespace, b.Namespace), strings.Compare(a.Name, b.Name))
	})
	writeKubeletJSON(w, list)
}

func writeKubeletJSON(w http.ResponseWriter, v any) {
	b, err := json.Marshal(v)
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.Write(b)
}
