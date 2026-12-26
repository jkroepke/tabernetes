package main

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

func TestPodUsage(t *testing.T) {
	u := podUsage{ctrs: map[int]usage{}}
	for _, line := range []string{"0 1500 4\n", "2 20 1\n", "net 1 2 3 4 5 6 7 8\n", "vol 4096 1024 100 90 data\n"} {
		if err := u.add(line); err != nil {
			t.Fatalf("%q: %v", line, err)
		}
	}
	if u.ctrs[0] != (usage{1500 * time.Millisecond, 4096}) || u.ctrs[2] != (usage{20 * time.Millisecond, 1024}) || len(u.ctrs) != 2 {
		t.Errorf("containers: %v", u.ctrs)
	}
	if u.net == nil || *u.net != (netUsage{[4]uint64{1, 2, 3, 4}, [4]uint64{5, 6, 7, 8}}) {
		t.Errorf("network: %v", u.net)
	}
	if len(u.vols) != 1 || u.vols[0] != (volUsage{"data", 4096, 1024, 100, 90}) {
		t.Errorf("volumes: %v", u.vols)
	}
	for _, line := range []string{"x 1 2\n", "net 1 2\n", "0 1\n"} {
		if err := u.add(line); err == nil {
			t.Errorf("no error for %q", line)
		}
	}
}

func monitoredPod() []podStats {
	at := time.UnixMilli(1700000000123)
	pod := &corev1.Pod{ObjectMeta: metav1.ObjectMeta{Name: "db", Namespace: "default", UID: "u1"}, Spec: corev1.PodSpec{Volumes: []corev1.Volume{
		{Name: "data", VolumeSource: corev1.VolumeSource{PersistentVolumeClaim: &corev1.PersistentVolumeClaimVolumeSource{ClaimName: "pgdata"}}},
		{Name: "tmp", VolumeSource: corev1.VolumeSource{EmptyDir: &corev1.EmptyDirVolumeSource{Medium: corev1.StorageMediumMemory}}},
		{Name: "conf", VolumeSource: corev1.VolumeSource{ConfigMap: &corev1.ConfigMapVolumeSource{}}},
	}}}
	res := corev1.ResourceRequirements{
		Requests: corev1.ResourceList{corev1.ResourceCPU: resource.MustParse("100m")},
		Limits:   corev1.ResourceList{corev1.ResourceCPU: resource.MustParse("500m"), corev1.ResourceMemory: resource.MustParse("64Mi")},
	}
	pod.Spec.Containers = []corev1.Container{{Name: "pg", Resources: res}, {Name: "side"}}
	return []podStats{{
		namespace: "default", name: "db", uid: "u1", started: time.Unix(1699999000, 0), at: at, pod: pod,
		ctrs: []containerStats{
			{usage: usage{1500 * time.Millisecond, 4096}, namespace: "default", pod: "db", name: "pg", uid: "u1", started: time.Unix(1699999001, 0), at: at, id: "c1", image: "postgres", resources: res},
			{usage: usage{500 * time.Millisecond, 1024}, namespace: "default", pod: "db", name: "side", uid: "u1", started: time.Unix(1699999002, 0), at: at, id: "c2", image: "busybox"},
		},
		net:  &netUsage{[4]uint64{1000, 10, 0, 1}, [4]uint64{2000, 20, 0, 0}},
		vols: []volUsage{{"data", 4096, 1024, 100, 90}, {"tmp", 8192, 8192, 100, 100}, {"conf", 1, 1, 1, 1}},
	}}
}

// wantLines also checks that the metrics of a family follow each other, once:
// Prometheus takes them only that way.
func wantLines(t *testing.T, got string, want ...string) {
	t.Helper()
	seen, family := map[string]bool{}, ""
	for line := range strings.Lines(got) {
		if name, ok := strings.CutPrefix(line, "# HELP "); ok {
			family, _, _ = strings.Cut(name, " ")
			if seen[family] {
				t.Errorf("%s twice", family)
			}
			seen[family] = true
		} else if !strings.HasPrefix(line, "#") && !strings.HasPrefix(line, family+"{") && !strings.HasPrefix(line, family+" ") {
			t.Errorf("a line outside of its family: %s", line)
		}
	}
	for _, w := range want {
		if !strings.Contains(got, w+"\n") {
			t.Errorf("no %q in\n%s", w, got)
		}
	}
}

func TestCAdvisorMetrics(t *testing.T) {
	got := cadvisorMetrics(monitoredPod(), 3*time.Second, 4, 1<<30, time.UnixMilli(1700000000500)).String()
	const pg = `container="pg",id="/kubepods/burstable/podu1/c1",image="postgres",name="c1",namespace="default",pod="db"`
	const pod = `container="",id="/kubepods/burstable/podu1",image="",name="",namespace="default",pod="db"`
	const node = `container="",id="/",image="",name="",namespace="",pod=""`
	wantLines(t, got,
		`container_cpu_usage_seconds_total{`+strings.Replace(pg, ",", `,cpu="total",`, 1)+`} 1.5 1700000000123`,
		`container_cpu_usage_seconds_total{`+strings.Replace(pod, ",", `,cpu="total",`, 1)+`} 2 1700000000123`,
		`container_cpu_usage_seconds_total{`+strings.Replace(node, ",", `,cpu="total",`, 1)+`} 3 1700000000500`,
		`container_memory_working_set_bytes{`+pg+`} 4096 1700000000123`,
		`container_memory_working_set_bytes{`+pod+`} 5120 1700000000123`,
		`container_memory_working_set_bytes{`+node+`} 5120 1700000000500`,
		`container_spec_cpu_period{`+pg+`} 100000 1700000000123`,
		`container_spec_cpu_quota{`+pg+`} 50000 1700000000123`,
		`container_spec_cpu_shares{`+pg+`} 102 1700000000123`,
		`container_spec_memory_limit_bytes{`+pg+`} 6.7108864e+07 1700000000123`,
		`container_start_time_seconds{`+pg+`} 1.699999001e+09 1700000000123`,
		`# HELP container_network_receive_packets_dropped_total Cumulative count of packets dropped while receiving`,
		`# HELP container_network_transmit_bytes_total Cumulative count of bytes transmitted`,
		`machine_cpu_cores 4`,
	)
	for _, want := range []string{
		`container_network_receive_bytes_total{container="",id="/kubepods/burstable/podu1/`,
		`image="registry.k8s.io/pause:3.10.2",interface="eth0",`,
		`namespace="default",pod="db"} 2000 1700000000123`,
	} {
		if !strings.Contains(got, want) {
			t.Errorf("no %q in\n%s", want, got)
		}
	}
	wantLines(t, cadvisorMetrics(nil, 0, 4, 1<<30, time.UnixMilli(1)).String(), `machine_memory_bytes 1.073741824e+09`)
}

func TestVolumeMetrics(t *testing.T) {
	var b metricText
	b.volumes(monitoredPod())
	const pvc = `{namespace="default",persistentvolumeclaim="pgdata"} `
	wantLines(t, b.String(), "kubelet_volume_stats_capacity_bytes"+pvc+"4096", "kubelet_volume_stats_available_bytes"+pvc+"1024", "kubelet_volume_stats_used_bytes"+pvc+"3072", "kubelet_volume_stats_inodes_used"+pvc+"10")
	if n := strings.Count(b.String(), "# TYPE"); n != 6 || strings.Count(b.String(), pvc) != 6 {
		t.Errorf("only the claim is a series:\n%s", b.String())
	}
}

func TestCounters(t *testing.T) {
	var c counters
	c.inc(startedPods, "")
	for _, uid := range []string{"u1", "u1", "u2"} {
		c.inc(probeTotal, series("pod_uid", uid, "result", "failed"))
	}
	var b metricText
	b.counter(&c, startedPods, "help")
	b.counter(&c, probeTotal, "help")
	b.counter(&c, startedContainers, "help")
	wantLines(t, b.String(), "kubelet_started_pods_total 1", `prober_probe_total{pod_uid="u1",result="failed"} 2`, `prober_probe_total{pod_uid="u2",result="failed"} 1`)
	c.forget(probeTotal, series("pod_uid", "u1"))
	b.Reset()
	b.counter(&c, probeTotal, "help")
	if s := b.String(); strings.Contains(s, "u1") || !strings.Contains(s, "u2") {
		t.Errorf("after the pod is gone:\n%s", s)
	}
}

func TestSummary(t *testing.T) {
	b, err := json.Marshal(summary("tab-1", monitoredPod(), 3*time.Second, 1<<30, time.UnixMilli(1700000000500)))
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{
		`"nodeName":"tab-1"`, `"usageCoreNanoSeconds":3000000000`, `"podRef":{"name":"db","namespace":"default","uid":"u1"}`,
		`"availableBytes":67104768`, `"rxBytes":1000`, `"txBytes":2000`, `"pvcRef":{"name":"pgdata","namespace":"default"}`, `"name":"tmp"`,
	} {
		if !strings.Contains(string(b), want) {
			t.Errorf("no %s in %s", want, b)
		}
	}
	if strings.Contains(string(b), `"conf"`) {
		t.Errorf("a volume without numbers of its own in %s", b)
	}
}
