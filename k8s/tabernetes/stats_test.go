package main

import (
	"strings"
	"testing"
	"time"
)

func TestResourceMetrics(t *testing.T) {
	at := time.UnixMilli(1700000000123)
	all := []containerStats{
		{usage: usage{1500 * time.Millisecond, 4096}, namespace: "default", pod: "a", name: "x", started: time.UnixMilli(1699999999000), at: at},
		{usage: usage{250 * time.Millisecond, 1024}, namespace: "default", pod: "a", name: "y", started: at, at: at},
	}
	got := string(resourceMetrics(all, 2*time.Second, at))
	for _, want := range []string{
		"# HELP container_cpu_usage_seconds_total [STABLE] Cumulative cpu time consumed by the container in core-seconds\n# TYPE container_cpu_usage_seconds_total counter\n",
		"container_cpu_usage_seconds_total{container=\"x\",namespace=\"default\",pod=\"a\"} 1.5 1700000000123\n",
		"container_memory_working_set_bytes{container=\"y\",namespace=\"default\",pod=\"a\"} 1024 1700000000123\n",
		"container_start_time_seconds{container=\"x\",namespace=\"default\",pod=\"a\"} 1699999999.000\n",
		"pod_cpu_usage_seconds_total{namespace=\"default\",pod=\"a\"} 1.75 1700000000123\n",
		"pod_memory_working_set_bytes{namespace=\"default\",pod=\"a\"} 5120 1700000000123\n",
		"node_cpu_usage_seconds_total 2 1700000000123\n",
		"node_memory_working_set_bytes 5120 1700000000123\n",
	} {
		if !strings.Contains(got, want) {
			t.Errorf("no %q in\n%s", want, got)
		}
	}
}

func TestNodeCPU(t *testing.T) {
	var c nodeCPU
	run := func(started int64, cpu time.Duration) containerStats {
		return containerStats{usage: usage{cpu: cpu}, uid: "u", name: "c", started: time.UnixMilli(started)}
	}
	for i, step := range []struct {
		all  []containerStats
		want time.Duration
	}{
		{[]containerStats{run(1, time.Second)}, time.Second},
		{[]containerStats{run(1, 3*time.Second)}, 3 * time.Second},
		{[]containerStats{run(2, time.Second)}, 4 * time.Second}, // restarted
		{nil, 4 * time.Second},
	} {
		if got := c.add(step.all); got != step.want {
			t.Errorf("step %d: %v, want %v", i, got, step.want)
		}
	}
}

func TestKubeletSubresources(t *testing.T) {
	for path, want := range map[string]string{
		"/metrics/resource":          "metrics",
		"/metrics":                   "metrics",
		"/healthz":                   "healthz proxy",
		"/stats/summary":             "stats",
		"/pods":                      "pods proxy",
		"/metricsx":                  "proxy",
		"/exec/default/web/nginx":    "proxy",
		"/containerLogs/default/a/b": "proxy",
	} {
		if got := strings.Join(kubeletSubresources(path), " "); got != want {
			t.Errorf("%s: %s, want %s", path, got, want)
		}
	}
}
