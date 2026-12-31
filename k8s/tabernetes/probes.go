package main

import (
	"bytes"
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"net"
	"net/http"
	"strconv"
	"strings"
	"time"

	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/credentials/insecure"
	grpchealth "google.golang.org/grpc/health/grpc_health_v1"
	grpcstatus "google.golang.org/grpc/status"
	corev1 "k8s.io/api/core/v1"
	"k8s.io/component-base/version"
	"k8s.io/kubernetes/pkg/probe"
	probehttp "k8s.io/kubernetes/pkg/probe/http"
	utilexec "k8s.io/utils/exec"
)

// Probes of the containers in a VM, as the prober of the kubelet runs them:
// startup first, then liveness and readiness, each with its delay, period,
// timeout and thresholds. httpGet, tcpSocket and grpc connect to the pod
// through the network card of the VM, as the kubelet does from the node;
// exec runs in the container like kubectl exec. A probe goroutine only
// reports a change; the loop of the pod (drive in vm.go) acts on it, in
// probed.

// startProbes starts the probes of c for its run run.
func (tp *tabPod) startProbes(v *vmPod, c *tabCtr, run int) {
	s := c.spec
	if c.kind == ctrEphemeral || s.StartupProbe == nil && s.LivenessProbe == nil && s.ReadinessProbe == nil {
		return
	}
	ctx, cancel := context.WithCancel(tp.ctx)
	tp.mu.Lock()
	if c.probes != nil {
		c.probes()
	}
	c.probes = cancel
	var live context.Context // of the startup and the liveness probe (killCtr)
	live, c.live = context.WithCancel(ctx)
	tp.mu.Unlock()
	post := func(kind string, ok bool) {
		tp.post(podEvent{kind: "probe", gen: v.gen, ctr: c, run: run, msg: kind, ok: ok})
	}
	go func() {
		if p := s.StartupProbe; p != nil {
			ok := false
			tp.probeLoop(live, v, c, "Startup", p, func(r bool) bool {
				ok = r
				post("startup", r)
				return true
			})
			if !ok {
				return
			}
		}
		if p := s.LivenessProbe; p != nil {
			go tp.probeLoop(live, v, c, "Liveness", p, func(r bool) bool {
				if !r {
					post("liveness", false)
				}
				return !r
			})
		}
		if p := s.ReadinessProbe; p != nil {
			// readiness starts as failed: a change to failed is no news
			last := false
			tp.probeLoop(ctx, v, c, "Readiness", p, func(r bool) bool {
				if r != last {
					last = r
					post("readiness", r)
				}
				return false
			})
		}
	}()
}

// probeLoop runs p until ctx ends or report returns true. report gets the
// result once the success or failure threshold is reached.
func (tp *tabPod) probeLoop(ctx context.Context, v *vmPod, c *tabCtr, name string, p *corev1.Probe, report func(ok bool) bool) {
	sec := func(s, def int32) time.Duration {
		if s <= 0 {
			s = def
		}
		return time.Duration(s) * time.Second
	}
	period, timeout := sec(p.PeriodSeconds, 10), sec(p.TimeoutSeconds, 1)
	successes, failures := max(p.SuccessThreshold, 1), max(p.FailureThreshold, 1)
	// The delay counts from the start of the container, also after a startup probe.
	tp.mu.Lock()
	begin := c.runAt.Add(time.Duration(p.InitialDelaySeconds) * time.Second)
	tp.mu.Unlock()
	select {
	case <-ctx.Done():
		return
	case <-time.After(time.Until(begin)):
	}
	// The kubelet runs a readiness probe again as soon as the state of the pod
	// changes, not only once per period: mostly a second after the start of the
	// container, which often is too slow for the first try. Programs start slower
	// here, so the pause grows from there, until the container was ready.
	pause := period
	if name == "Readiness" {
		pause = min(time.Second, period)
	}
	var ok, failed int32
	for {
		start := time.Now()
		pctx, cancel := context.WithTimeout(ctx, timeout)
		res, out := tp.probe(pctx, v, c, p, timeout)
		cancel()
		if ctx.Err() != nil {
			return
		}
		good := res != probe.Failure
		if back := tp.n.away(); !good && back != nil {
			// The browser of the node does not answer. That says nothing about the container, and on another
			// machine the kubelet would still reach it.
			select {
			case <-ctx.Done():
				return
			case <-back:
			}
			ok, failed = 0, 0
			continue
		}
		if res == probe.Warning {
			c.event(corev1.EventTypeWarning, "ProbeWarning", name+" probe warning: "+out)
		}
		result := "failed"
		if good {
			result = "successful"
		}
		tp.n.counts.inc(probeTotal, series("container", c.spec.Name, "namespace", tp.namespace, "pod", tp.name, "pod_uid", string(tp.uid), "probe_type", name, "result", result))
		if good {
			ok, failed = ok+1, 0
			if ok >= successes {
				pause = period
				if report(true) {
					return
				}
			}
		} else {
			ok, failed = 0, failed+1
			c.event(corev1.EventTypeWarning, "Unhealthy", name+" probe failed: "+out)
			if failed >= failures && report(false) {
				return
			}
		}
		// The period is from start to start, as with the ticker of the kubelet.
		select {
		case <-ctx.Done():
			return
		case <-time.After(time.Until(start.Add(pause))):
			pause = min(2*pause, period)
		}
	}
}

// probe runs p once and returns the result with the output, as the kubelet
// tells it in the event of a failed probe.
func (tp *tabPod) probe(ctx context.Context, v *vmPod, c *tabCtr, p *corev1.Probe, timeout time.Duration) (probe.Result, string) {
	dialPort := func(ctx context.Context, port int) (net.Conn, error) { return tp.dialPort(ctx, v, port) }
	switch {
	case p.Exec != nil:
		var out bytes.Buffer
		err := v.exec(ctx, c, p.Exec.Command, nil, &out, &out)
		if ctx.Err() == context.DeadlineExceeded {
			return probe.Failure, fmt.Sprintf("command %q timed out", strings.Join(p.Exec.Command, " "))
		}
		if _, ok := errors.AsType[utilexec.CodeExitError](err); ok || err == nil {
			return probeResult(err == nil), out.String()
		}
		return probe.Failure, err.Error()
	case p.HTTPGet != nil:
		req, err := probehttp.NewRequestForHTTPGetAction(p.HTTPGet, &c.spec, tp.ip, "probe")
		if err != nil {
			return probe.Failure, err.Error()
		}
		client := &http.Client{
			Timeout:       timeout,
			Transport:     tp.transport(v),
			CheckRedirect: probehttp.RedirectChecker(false),
		}
		res, out, err := probehttp.DoHTTPProbe(req.WithContext(ctx), client)
		if err != nil {
			return probe.Failure, err.Error()
		}
		return res, out // probe.Warning for a redirect to another host
	case p.TCPSocket != nil:
		port, err := probe.ResolveContainerPort(p.TCPSocket.Port, &c.spec)
		if err != nil {
			return probe.Failure, err.Error()
		}
		conn, err := dialPort(ctx, port)
		if err != nil {
			return probe.Failure, err.Error()
		}
		conn.Close()
		return probe.Success, ""
	case p.GRPC != nil:
		ok, out := tp.grpcProbe(ctx, p.GRPC, timeout, dialPort)
		return probeResult(ok), out
	}
	return probe.Failure, "the probe has no handler"
}

func probeResult(ok bool) probe.Result {
	if ok {
		return probe.Success
	}
	return probe.Failure
}

// dialPort connects to a port of the pod, until ctx ends.
func (tp *tabPod) dialPort(ctx context.Context, v *vmPod, port int) (net.Conn, error) {
	type res struct {
		c   net.Conn
		err error
	}
	ch := make(chan res, 1)
	go func() {
		conn, err := v.dial(int32(port))
		ch <- res{conn, err}
	}()
	select {
	case r := <-ch:
		return r.c, r.err
	case <-ctx.Done():
		go func() {
			if r := <-ch; r.c != nil {
				r.c.Close()
			}
		}()
		return nil, fmt.Errorf("dial tcp %s: i/o timeout", net.JoinHostPort(tp.ip, strconv.Itoa(port)))
	}
}

// transport is for the requests of the kubelet to the pod: every address is
// the pod, and its certificate is not checked.
func (tp *tabPod) transport(v *vmPod) *http.Transport {
	return &http.Transport{
		DisableKeepAlives: true,
		TLSClientConfig:   &tls.Config{InsecureSkipVerify: true},
		DialContext: func(ctx context.Context, _, addr string) (net.Conn, error) {
			_, p, err := net.SplitHostPort(addr)
			if err != nil {
				return nil, err
			}
			port, err := strconv.Atoi(p)
			if err != nil {
				return nil, err
			}
			return tp.dialPort(ctx, v, port)
		},
	}
}

// grpcProbe asks the health service of the container, with the messages of
// the gRPC prober of the kubelet (k8s.io/kubernetes/pkg/probe/grpc).
func (tp *tabPod) grpcProbe(ctx context.Context, g *corev1.GRPCAction, timeout time.Duration, dialPort func(context.Context, int) (net.Conn, error)) (bool, string) {
	addr := net.JoinHostPort(tp.ip, strconv.Itoa(int(g.Port)))
	conn, err := grpc.NewClient("passthrough:///"+addr,
		grpc.WithTransportCredentials(insecure.NewCredentials()),
		grpc.WithUserAgent(fmt.Sprintf("kube-probe/%s.%s", version.Get().Major, version.Get().Minor)),
		grpc.WithContextDialer(func(ctx context.Context, _ string) (net.Conn, error) { return dialPort(ctx, int(g.Port)) }),
	)
	if err != nil {
		return false, fmt.Sprintf("error: failed to connect service at %q: %+v", addr, err)
	}
	defer conn.Close()
	service := ""
	if g.Service != nil {
		service = *g.Service
	}
	resp, err := grpchealth.NewHealthClient(conn).Check(ctx, &grpchealth.HealthCheckRequest{Service: service})
	if err != nil {
		if s, ok := grpcstatus.FromError(err); ok {
			switch s.Code() {
			case codes.Unimplemented:
				return false, "error: this server does not implement the grpc health protocol (grpc.health.v1.Health): " + s.Message()
			case codes.DeadlineExceeded:
				return false, fmt.Sprintf("timeout: health rpc did not complete within %v", timeout)
			case codes.Unavailable:
				return false, fmt.Sprintf("timeout: failed to connect service %q within %v: %+v", addr, timeout, err)
			}
		}
		return false, fmt.Sprintf("error: health rpc probe failed: %+v", err)
	}
	if resp.GetStatus() != grpchealth.HealthCheckResponse_SERVING {
		return false, fmt.Sprintf("service unhealthy (responded with %q)", resp.GetStatus().String())
	}
	return true, "service healthy"
}

// probed acts on a result of a probe in the loop of the pod. advance goes
// on with the next init container after a sidecar started.
func (tp *tabPod) probed(v *vmPod, c *tabCtr, e podEvent, advance func(*tabCtr)) {
	tp.mu.Lock()
	current := e.run == c.run && c.status.State.Running != nil && (tp.down == nil || e.msg == "readiness")
	if !current {
		tp.mu.Unlock()
		return
	}
	switch e.msg {
	case "startup":
		if e.ok {
			c.startupOK = true
			c.ready = c.spec.ReadinessProbe == nil
		}
	case "readiness":
		c.ready = e.ok && c.startupOK
	}
	tp.mu.Unlock()
	switch {
	case e.msg == "startup" && e.ok:
		tp.update()
		if c.sidecar {
			advance(c)
		}
	case e.msg == "readiness":
		tp.update()
	default:
		// a failed startup or liveness probe: the container is killed
		// and started again by its restart policy
		go func() {
			g := newGrace(probeGrace(tp.pod, c, e.msg))
			defer g.end()
			tp.killCtr(g, v, c, fmt.Sprintf("Container %s failed %s probe, will be restarted", c.spec.Name, e.msg), nil)
		}()
	}
}

// probeGrace is the time a container gets to stop after a failed probe: the
// one of the probe, else the one of the pod.
func probeGrace(pod *corev1.Pod, c *tabCtr, kind string) time.Duration {
	var p *corev1.Probe
	switch kind {
	case "startup":
		p = c.spec.StartupProbe
	case "liveness":
		p = c.spec.LivenessProbe
	}
	if p != nil && p.TerminationGracePeriodSeconds != nil {
		return time.Duration(*p.TerminationGracePeriodSeconds) * time.Second
	}
	return podGrace(pod)
}
