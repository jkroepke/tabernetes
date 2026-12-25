package main

import (
	"bufio"
	"bytes"
	"cmp"
	"context"
	"encoding/binary"
	"fmt"
	"io"
	"net/http"
	"slices"
	"strings"
	"sync"
	"time"

	authenticationv1 "k8s.io/api/authentication/v1"
	authorizationv1 "k8s.io/api/authorization/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"
)

// What the pods use, for kubectl top and the HorizontalPodAutoscaler. The
// kubelet of a tab has the endpoint /metrics/resource, as every kubelet, and
// metrics-server in a pod reads it. Nothing is measured until someone asks: the
// kernel of a pod counts the CPU time and the memory of its processes anyway,
// and init adds them up for each container (session_stats in
// wasmkernel/init/init.c).

type usage struct {
	cpu    time.Duration // since the container started
	memory int64         // bytes
}

// usage asks init for what the containers use, by their index.
func (v *vmPod) usage(ctx context.Context) (map[int]usage, error) {
	conn, err := v.dial(vmExecPort)
	if err != nil {
		return nil, err
	}
	defer conn.Close()
	defer context.AfterFunc(ctx, func() { conn.Close() })()
	if _, err := io.WriteString(conn, "{\"stats\":true}\n"); err != nil {
		return nil, err
	}
	out, r := map[int]usage{}, bufio.NewReader(conn)
	for {
		var h [5]byte
		if _, err := io.ReadFull(r, h[:]); err != nil {
			return nil, err
		}
		b := make([]byte, binary.BigEndian.Uint32(h[1:]))
		if _, err := io.ReadFull(r, b); err != nil {
			return nil, err
		}
		switch h[0] {
		case vmStdout:
			var i int
			var ms, kib int64
			if _, err := fmt.Sscan(string(b), &i, &ms, &kib); err != nil {
				return nil, err
			}
			out[i] = usage{time.Duration(ms) * time.Millisecond, kib << 10}
		case vmExit:
			return out, nil
		default:
			return nil, fmt.Errorf("init: %s", b)
		}
	}
}

type containerStats struct {
	usage
	namespace, pod, name string
	uid                  types.UID
	started, at          time.Time
}

// stats asks the VMs of all pods at once. A pod that does not answer is left out.
func (n *tabNode) stats(ctx context.Context) []containerStats {
	n.mu.Lock()
	pods := make([]*tabPod, 0, len(n.pods))
	for _, tp := range n.pods {
		pods = append(pods, tp)
	}
	n.mu.Unlock()
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	var mu sync.Mutex
	var wg sync.WaitGroup
	var out []containerStats
	for _, tp := range pods {
		v, _ := tp.running().(*vmPod)
		if v == nil {
			continue
		}
		wg.Go(func() {
			use, err := v.usage(ctx)
			if err != nil {
				return
			}
			at := time.Now()
			tp.mu.Lock()
			defer tp.mu.Unlock()
			for _, c := range tp.ctrs {
				if u, ok := use[c.index]; ok && c.status.State.Running != nil {
					mu.Lock()
					out = append(out, containerStats{u, tp.namespace, tp.name, c.spec.Name, tp.uid, c.runAt, at})
					mu.Unlock()
				}
			}
		})
	}
	wg.Wait()
	slices.SortFunc(out, func(a, b containerStats) int {
		return cmp.Or(strings.Compare(a.namespace, b.namespace), strings.Compare(a.pod, b.pod), strings.Compare(a.name, b.name))
	})
	return out
}

// nodeCPU adds up the CPU time of the containers. The one of a container that
// is gone stays in it: a counter must not go back.
type nodeCPU struct {
	mu    sync.Mutex
	total time.Duration
	last  map[string]time.Duration // by the run of a container
}

func (c *nodeCPU) add(all []containerStats) time.Duration {
	c.mu.Lock()
	defer c.mu.Unlock()
	now := map[string]time.Duration{}
	for _, s := range all {
		run := fmt.Sprint(s.uid, s.name, s.started.UnixNano())
		if d := s.cpu - c.last[run]; d > 0 {
			c.total += d
		}
		now[run] = max(s.cpu, c.last[run])
	}
	c.last = now
	return c.total
}

// serveResourceMetrics has the metrics of the kubelet for metrics-server
// (pkg/kubelet/metrics/collectors/resource_metrics.go).
func (n *tabNode) serveResourceMetrics(w http.ResponseWriter, r *http.Request) {
	all := n.stats(r.Context())
	w.Header().Set("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
	w.Write(resourceMetrics(all, n.cpu.add(all), time.Now()))
}

func resourceMetrics(all []containerStats, nodeCPU time.Duration, now time.Time) []byte {
	var b bytes.Buffer
	family := func(name, stability, help, kind string) {
		fmt.Fprintf(&b, "# HELP %s [%s] %s\n# TYPE %s %s\n", name, stability, help, name, kind)
	}
	type pod struct{ namespace, name string }
	var pods []pod
	cpu, memory, at, nodeMemory := map[pod]time.Duration{}, map[pod]int64{}, map[pod]time.Time{}, int64(0)
	for _, s := range all {
		p := pod{s.namespace, s.pod}
		if _, ok := at[p]; !ok {
			pods = append(pods, p)
		}
		cpu[p] += s.cpu
		memory[p] += s.memory
		at[p] = s.at
		nodeMemory += s.memory
	}
	labels := func(s containerStats) string {
		return fmt.Sprintf("{container=%q,namespace=%q,pod=%q}", s.name, s.namespace, s.pod)
	}
	if len(all) > 0 {
		family("container_cpu_usage_seconds_total", "STABLE", "Cumulative cpu time consumed by the container in core-seconds", "counter")
		for _, s := range all {
			fmt.Fprintf(&b, "container_cpu_usage_seconds_total%s %g %d\n", labels(s), s.cpu.Seconds(), s.at.UnixMilli())
		}
		family("container_memory_working_set_bytes", "STABLE", "Current memory usage of the container in bytes: committed memory on Windows, working set on other platforms", "gauge")
		for _, s := range all {
			fmt.Fprintf(&b, "container_memory_working_set_bytes%s %d %d\n", labels(s), s.memory, s.at.UnixMilli())
		}
		family("container_start_time_seconds", "STABLE", "Start time of the container since unix epoch in seconds", "gauge")
		for _, s := range all {
			fmt.Fprintf(&b, "container_start_time_seconds%s %.3f\n", labels(s), float64(s.started.UnixMilli())/1000)
		}
	}
	family("node_cpu_usage_seconds_total", "STABLE", "Cumulative cpu time consumed by the node in core-seconds", "counter")
	fmt.Fprintf(&b, "node_cpu_usage_seconds_total %g %d\n", nodeCPU.Seconds(), now.UnixMilli())
	family("node_memory_working_set_bytes", "STABLE", "Current memory usage of the node in bytes: committed memory on Windows, working set on other platforms", "gauge")
	fmt.Fprintf(&b, "node_memory_working_set_bytes %d %d\n", nodeMemory, now.UnixMilli())
	if len(all) > 0 {
		family("pod_cpu_usage_seconds_total", "STABLE", "Cumulative cpu time consumed by the pod in core-seconds", "counter")
		for _, p := range pods {
			fmt.Fprintf(&b, "pod_cpu_usage_seconds_total{namespace=%q,pod=%q} %g %d\n", p.namespace, p.name, cpu[p].Seconds(), at[p].UnixMilli())
		}
		family("pod_memory_working_set_bytes", "STABLE", "Current memory usage of the pod in bytes: committed memory on Windows, working set on other platforms", "gauge")
		for _, p := range pods {
			fmt.Fprintf(&b, "pod_memory_working_set_bytes{namespace=%q,pod=%q} %d %d\n", p.namespace, p.name, memory[p], at[p].UnixMilli())
		}
	}
	family("resource_scrape_error", "STABLE", "1 if there was an error while getting container metrics, 0 otherwise", "gauge")
	fmt.Fprintln(&b, "resource_scrape_error 0")
	return b.Bytes()
}

// authorized lets a client from the pod network in, as a kubelet with
// --authorization-mode=Webhook does: kube-apiserver knows the token, and its
// user may access that subresource of the node (InstallAuthFilter and
// GetRequestAttributes in pkg/kubelet/server).
func (n *tabNode) authorized(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		token, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
		if !ok {
			http.Error(w, "Unauthorized", http.StatusUnauthorized)
			return
		}
		review, err := n.cs.AuthenticationV1().TokenReviews().Create(r.Context(), &authenticationv1.TokenReview{Spec: authenticationv1.TokenReviewSpec{Token: token}}, metav1.CreateOptions{})
		if err != nil || !review.Status.Authenticated {
			http.Error(w, "Unauthorized", http.StatusUnauthorized)
			return
		}
		user, verb, subresources := review.Status.User, kubeletVerbs[r.Method], kubeletSubresources(r.URL.Path)
		extra := map[string]authorizationv1.ExtraValue{}
		for k, v := range user.Extra {
			extra[k] = authorizationv1.ExtraValue(v)
		}
		for _, sub := range subresources {
			access, err := n.cs.AuthorizationV1().SubjectAccessReviews().Create(r.Context(), &authorizationv1.SubjectAccessReview{Spec: authorizationv1.SubjectAccessReviewSpec{
				User: user.Username, UID: user.UID, Groups: user.Groups, Extra: extra,
				ResourceAttributes: &authorizationv1.ResourceAttributes{Verb: verb, Version: "v1", Resource: "nodes", Subresource: sub, Name: n.name},
			}}, metav1.CreateOptions{})
			if err != nil {
				http.Error(w, fmt.Sprintf("Authorization error (user=%s, verb=%s, resource=nodes, subresource=%s)", user.Username, verb, sub), http.StatusInternalServerError)
				return
			}
			if access.Status.Allowed {
				next.ServeHTTP(w, r)
				return
			}
		}
		http.Error(w, fmt.Sprintf("Forbidden (user=%s, verb=%s, resource=nodes, subresource(s)=%v)", user.Username, verb, subresources), http.StatusForbidden)
	})
}

var kubeletVerbs = map[string]string{
	http.MethodPost: "create", http.MethodGet: "get", http.MethodPut: "update", http.MethodPatch: "patch", http.MethodDelete: "delete",
}

// kubeletSubresources: one of them is enough. Logs, exec and the rest need
// nodes/proxy.
func kubeletSubresources(path string) []string {
	switch {
	case path == "/metrics" || strings.HasPrefix(path, "/metrics/"):
		return []string{"metrics"}
	case path == "/healthz":
		return []string{"healthz", "proxy"}
	}
	return []string{"proxy"}
}
