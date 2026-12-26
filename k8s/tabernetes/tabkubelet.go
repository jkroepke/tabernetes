package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"math"
	"net"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	corev1 "k8s.io/api/core/v1"
	"k8s.io/client-go/transport"
	"k8s.io/cri-streaming/pkg/streaming/portforward"
	"k8s.io/cri-streaming/pkg/streaming/remotecommand"
	"k8s.io/kubernetes/pkg/api/legacyscheme"
)

// The kubelet API of the tab node, as far as kubectl and monitoring use it:
// logs, exec, port-forward and, for container images, attach, and the metrics
// (stats.go, kubeletmetrics.go). The apiserver reaches it on
// <node IP>:10250 in the in-process network: the kubelet runs in the same Go
// as the control plane, in the shared worker or in the tab. It does not check
// the client there: only the apiserver gets to it. Pods get to podKubeletPort
// instead (reachNode in clusternet.go), which asks who they are (stats.go).

const (
	streamIdleTimeout     = 4 * time.Hour
	streamCreationTimeout = 30 * time.Second

	podKubeletPort = "10251" // for a pod it is port 10250
)

func (n *tabNode) serveKubelet() (func(), error) {
	n.ca.issue(n.name+"-kubelet", n.name, nil, true, []string{n.name}, []net.IP{net.ParseIP(n.ip)})
	cert, err := tls.LoadX509KeyPair(p(n.name+"-kubelet.crt"), p(n.name+"-kubelet.key"))
	if err != nil {
		return nil, err
	}
	l, err := net.Listen("tcp", n.ip+":10250")
	if err != nil {
		return nil, err
	}
	pl, err := net.Listen("tcp", net.JoinHostPort(n.ip, podKubeletPort))
	if err != nil {
		l.Close()
		return nil, err
	}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) { io.WriteString(w, "ok") })
	mux.HandleFunc("GET /metrics", n.serveMetrics)
	mux.HandleFunc("GET /metrics/cadvisor", n.serveCAdvisor)
	mux.HandleFunc("GET /metrics/probes", n.serveProbeMetrics)
	mux.HandleFunc("GET /metrics/resource", n.serveResourceMetrics)
	mux.HandleFunc("GET /stats/summary", n.serveSummary)
	mux.HandleFunc("GET /pods", n.servePods)
	mux.HandleFunc("GET /containerLogs/{ns}/{pod}/{container}", n.serveLogs)
	mux.HandleFunc("/exec/{ns}/{pod}/{container}", n.serveExec)
	mux.HandleFunc("/exec/{ns}/{pod}/{uid}/{container}", n.serveExec)
	mux.HandleFunc("/portForward/{ns}/{pod}", n.servePortForward)
	mux.HandleFunc("/portForward/{ns}/{pod}/{uid}", n.servePortForward)
	mux.HandleFunc("/attach/{ns}/{pod}/{container}", n.serveAttach)
	mux.HandleFunc("/attach/{ns}/{pod}/{uid}/{container}", n.serveAttach)
	// It listens for the address and its certificate, but the apiserver calls it
	// without TLS (transport/inprocess.go in _overlay).
	stop := make(chan struct{})
	if err := transport.ServeInProcess(l.Addr().String(), mux, false, stop); err != nil {
		l.Close()
		pl.Close()
		return nil, err
	}
	conf := &tls.Config{Certificates: []tls.Certificate{cert}}
	srv := &http.Server{Handler: mux, ReadHeaderTimeout: 10 * time.Second}
	go srv.Serve(tls.NewListener(l, conf))
	forPods := &http.Server{Handler: n.authorized(mux), ReadHeaderTimeout: 10 * time.Second}
	go forPods.Serve(tls.NewListener(pl, conf))
	return func() {
		close(stop)
		srv.Close()
		forPods.Close()
		l.Close()
		pl.Close()
	}, nil
}

// pod finds the pod of a request, also by UID if the request names one, and
// the container it names (the first one if it names none).
func (n *tabNode) pod(w http.ResponseWriter, r *http.Request) (*tabPod, *tabCtr) {
	tp := n.podByName(r.PathValue("ns"), r.PathValue("pod"))
	if tp == nil || (r.PathValue("uid") != "" && r.PathValue("uid") != string(tp.uid)) {
		http.Error(w, "pod does not exist", http.StatusNotFound)
		return nil, nil
	}
	name := r.PathValue("container")
	tp.mu.Lock()
	c := tp.container(name)
	tp.mu.Unlock()
	if c == nil {
		http.Error(w, fmt.Sprintf("container %s is not valid for pod %s", name, tp.name), http.StatusNotFound)
		return nil, nil
	}
	return tp, c
}

func (n *tabNode) serveLogs(w http.ResponseWriter, r *http.Request) {
	tp, c := n.pod(w, r)
	if tp == nil {
		return
	}
	o := &corev1.PodLogOptions{}
	if err := legacyscheme.ParameterCodec.DecodeParameters(r.URL.Query(), corev1.SchemeGroupVersion, o); err != nil {
		http.Error(w, `{"message": "Unable to decode query."}`, http.StatusBadRequest)
		return
	}
	follow := o.Follow
	tp.mu.Lock()
	logs := c.logs
	waiting := c.status.State.Waiting
	if o.Previous {
		logs, waiting = c.prev, nil
	}
	tp.mu.Unlock()
	if logs == nil {
		http.Error(w, fmt.Sprintf("previous terminated container %q in pod %q not found", c.spec.Name, tp.name), http.StatusBadRequest)
		return
	}
	lines, next, more := logs.since(0)
	if waiting != nil && next == 0 {
		// as the kubelet says it while the image is pulled
		http.Error(w, fmt.Sprintf("container %q in pod %q is waiting to start: %s", c.spec.Name, tp.name, waiting.Reason), http.StatusBadRequest)
		return
	}
	if t := o.TailLines; t != nil && *t < int64(len(lines)) {
		lines = lines[int64(len(lines))-*t:]
	}
	var from time.Time
	if o.SinceSeconds != nil {
		from = time.Now().Add(-time.Duration(*o.SinceSeconds) * time.Second)
	} else if o.SinceTime != nil {
		from = o.SinceTime.Time
	}
	for len(lines) > 0 && lines[0].t.Before(from) {
		lines = lines[1:]
	}
	if !follow && !o.Previous {
		tp.mu.Lock()
		if c.logs == logs {
			c.seen, c.seenAt = logs.start(next), time.Now()
		}
		tp.mu.Unlock()
	}
	w.Header().Set("Content-Type", "text/plain")
	bw := bufio.NewWriter(w)
	flush := func() bool {
		if err := bw.Flush(); err != nil {
			return false
		}
		if f, ok := w.(http.Flusher); ok {
			f.Flush()
		}
		return true
	}
	for {
		for _, l := range lines {
			text := l.text
			if o.Timestamps {
				text = l.t.UTC().Format(time.RFC3339Nano) + " " + text
			}
			if !l.partial {
				text += "\n"
			}
			if o.LimitBytes != nil {
				text = text[:min(int64(len(text)), *o.LimitBytes)]
				*o.LimitBytes -= int64(len(text))
			}
			bw.WriteString(text)
		}
		if !flush() || !follow || o.LimitBytes != nil && *o.LimitBytes == 0 {
			return
		}
		select {
		case <-logs.done:
			follow = false
		case <-more:
		case <-tp.ctx.Done():
			return
		case <-r.Context().Done():
			return
		}
		lines, next, more = logs.since(next)
	}
}

// executor runs kubectl exec in the workload of a pod.
type executor struct{ tp *tabPod }

func (e executor) ExecInContainer(ctx context.Context, _, _, name string, cmd []string, in io.Reader, out, errOut io.WriteCloser, tty bool, resize <-chan remotecommand.TerminalSize, _ time.Duration) error {
	w, c, err := e.target(name)
	if err != nil {
		return err
	}
	if out == nil {
		out = nopCloser{io.Discard}
	}
	if errOut == nil {
		errOut = out // a tty has no stderr
	}
	ctx, cancel := e.podContext(ctx)
	defer cancel()
	if v, ok := w.(*vmPod); ok {
		return v.stream(ctx, c, nil, cmd, in, out, errOut, tty, resize)
	}
	wl, ok := w.(workload)
	if !ok {
		return fmt.Errorf("container not found (%q)", name)
	}
	if in == nil {
		in = eofReader{}
	}
	if tty {
		// The workload reads lines: the tty does the editing, as in
		// canonical mode.
		o := &crlfWriter{w: out}
		in, out, errOut = lineDiscipline(in, o), nopCloser{o}, nopCloser{o}
	}
	return wl.exec(ctx, cmd, in, out, errOut)
}

// running tells whether c runs, and answers the request if it does not, as the
// kubelet does before it upgrades the connection.
func (e executor) running(w http.ResponseWriter, c *tabCtr) bool {
	_, _, err := e.target(c.spec.Name)
	if err != nil {
		w.WriteHeader(http.StatusInternalServerError)
		io.WriteString(w, err.Error())
	}
	return err == nil
}

// target is what runs the pod and the container name, if it runs.
func (e executor) target(name string) (dialer, *tabCtr, error) {
	tp := e.tp
	tp.mu.Lock()
	defer tp.mu.Unlock()
	c := tp.container(name)
	if c == nil || tp.w == nil || c.status.State.Running == nil {
		return nil, nil, fmt.Errorf("container not found (%q)", name)
	}
	return tp.w, c, nil
}

// crlfWriter turns \n into \r\n, as a tty does on output (onlcr).
type crlfWriter struct {
	mu sync.Mutex
	w  io.Writer
}

func (c *crlfWriter) Write(b []byte) (int, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if _, err := c.w.Write(bytes.ReplaceAll(b, []byte("\n"), []byte("\r\n"))); err != nil {
		return 0, err
	}
	return len(b), nil
}

// lineDiscipline is the canonical mode of a tty for a workload that has no
// tty of its own: it echoes the keys, edits the line and hands it on with
// Enter. Ctrl-C sends \x03 and ends the input, as does Ctrl-D on an empty
// line.
func lineDiscipline(in io.Reader, echo io.Writer) io.Reader {
	pr, pw := io.Pipe()
	go func() {
		defer pw.Close()
		var line []rune
		esc := 0 // in an escape sequence (arrow keys): 1 after ESC, 2 after ESC [
		buf := make([]byte, 4096)
		for {
			n, err := in.Read(buf)
			for _, r := range string(buf[:n]) {
				switch {
				case esc == 1:
					esc = 0
					if r == '[' || r == 'O' {
						esc = 2
					}
				case esc == 2:
					if r >= 0x40 && r <= 0x7e {
						esc = 0
					}
				case r == 0x1b:
					esc = 1
				case r == '\r' || r == '\n':
					io.WriteString(echo, "\n")
					if _, err := io.WriteString(pw, string(line)+"\n"); err != nil {
						return
					}
					line = nil
				case r == 0x7f || r == '\b':
					if len(line) > 0 {
						line = line[:len(line)-1]
						io.WriteString(echo, "\b \b")
					}
				case r == 0x15: // Ctrl-U
					io.WriteString(echo, strings.Repeat("\b \b", len(line)))
					line = nil
				case r == 0x03:
					io.WriteString(echo, "^C\n")
					io.WriteString(pw, "\x03\n")
					return
				case r == 0x04:
					if len(line) == 0 {
						return
					}
				case r < 0x20:
				default:
					line = append(line, r)
					io.WriteString(echo, string(r))
				}
			}
			if err != nil {
				return
			}
		}
	}()
	return pr
}

// podContext ends with the pod.
func (e executor) podContext(ctx context.Context) (context.Context, context.CancelFunc) {
	ctx, cancel := context.WithCancel(ctx)
	go func() {
		select {
		case <-e.tp.ctx.Done():
			cancel()
		case <-ctx.Done():
		}
	}()
	return ctx, cancel
}

// AttachContainer connects kubectl attach to the main process of a container
// image. The other workloads have none.
func (e executor) AttachContainer(ctx context.Context, _, _, name string, in io.Reader, out, errOut io.WriteCloser, tty bool, resize <-chan remotecommand.TerminalSize) error {
	if out == nil {
		out = nopCloser{io.Discard}
	}
	if errOut == nil {
		errOut = out
	}
	before := e.unseen(name, true)
	w, c, err := e.target(name)
	if err != nil {
		if before.rest(ctx, 0, out) {
			return nil
		}
		return err
	}
	s, ok := w.(*vmPod)
	if !ok {
		return errors.New("this workload has no process to attach to: use kubectl exec or kubectl logs")
	}
	podCtx, cancel := e.podContext(ctx)
	defer cancel()
	var got atomic.Int64 // the output that the client has, counted from the start of the container
	err = s.stream(podCtx, c, func(n int) {
		got.Add(int64(n))
		before.until(ctx, n, out)
	}, nil, in, countingWriter{out, &got}, countingWriter{errOut, &got}, tty, resize)
	if err != nil && ctx.Err() == nil && before.rest(ctx, int(got.Load()), out) || errors.Is(err, errAttachClosed) {
		return nil
	}
	return err
}

type countingWriter struct {
	io.Writer
	n *atomic.Int64
}

func (w countingWriter) Write(b []byte) (int, error) {
	w.n.Add(int64(len(b)))
	return w.Writer.Write(b)
}

// unseen is the output of a container that its clients have not seen: kubectl
// run -it prints the log and attaches then. Here a container starts and ends
// within milliseconds, so what it writes between the two would be lost, and
// the container is often gone before kubectl attaches.
type unseen struct {
	logs *logBuffer
	from int
}

// unseenFor is how long after the start of a container, or after a client read
// its log, an attach still gets what it missed.
const unseenFor = 5 * time.Second

// unseen returns what a client that attaches to the container now has missed.
// With take, the next one does not get it again.
func (e executor) unseen(name string, take bool) unseen {
	tp := e.tp
	tp.mu.Lock()
	defer tp.mu.Unlock()
	c := tp.container(name)
	if c == nil || time.Since(c.seenAt) > unseenFor {
		return unseen{}
	}
	if take {
		c.seenAt = time.Time{}
	}
	return unseen{c.logs, c.seen}
}

// until writes the output up to byte n. The log gets it a moment later than an
// attached client.
func (u unseen) until(ctx context.Context, n int, w io.Writer) {
	if u.logs != nil && n > u.from {
		u.logs.wait(ctx, n, time.Second)
		w.Write(u.logs.between(u.from, n))
	}
}

// rest writes the output after byte n of a container that has ended. It
// returns false if there is nothing to tell, or if the container runs.
func (u unseen) rest(ctx context.Context, n int, w io.Writer) bool {
	if u.logs == nil || !u.logs.wait(ctx, math.MaxInt, time.Second) {
		return false
	}
	w.Write(u.logs.between(max(n, u.from), math.MaxInt))
	return true
}

type eofReader struct{}

func (eofReader) Read([]byte) (int, error) { return 0, io.EOF }

type nopCloser struct{ io.Writer }

func (nopCloser) Close() error { return nil }

func (n *tabNode) serveExec(w http.ResponseWriter, r *http.Request) {
	tp, c := n.pod(w, r)
	if tp == nil {
		return
	}
	opts, err := remotecommand.NewOptions(r)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	if !(executor{tp}).running(w, c) {
		return
	}
	remotecommand.ServeExec(w, r, executor{tp}, tp.name, string(tp.uid), c.spec.Name, r.URL.Query()["command"], opts,
		streamIdleTimeout, streamCreationTimeout, remotecommand.SupportedStreamingProtocols)
}

func (n *tabNode) serveAttach(w http.ResponseWriter, r *http.Request) {
	tp, c := n.pod(w, r)
	if tp == nil {
		return
	}
	opts, err := remotecommand.NewOptions(r)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	if (executor{tp}).unseen(c.spec.Name, false).logs == nil && !(executor{tp}).running(w, c) {
		return
	}
	remotecommand.ServeAttach(w, r, executor{tp}, tp.name, string(tp.uid), c.spec.Name, opts,
		streamIdleTimeout, streamCreationTimeout, remotecommand.SupportedStreamingProtocols)
}

// forwarder connects kubectl port-forward to a port of the workload. Like
// containerd it asks for localhost inside of the pod: also a server that
// listens there only answers, and one on the address of the pod only does not.
type forwarder struct{ tp *tabPod }

func (f forwarder) PortForward(ctx context.Context, _, _ string, port int32, stream io.ReadWriteCloser) error {
	wl := f.tp.running()
	if wl == nil {
		return errors.New("the container is not running")
	}
	var c net.Conn
	var err error
	if v, ok := wl.(*vmPod); ok {
		if c, err = v.dialAddr("127.0.0.1", port); err != nil {
			err = fmt.Errorf("failed to execute portforward in network namespace: failed to connect to localhost:%d inside namespace %q, IPv4: %w", port, f.tp.uid, err)
		}
	} else {
		c, err = wl.dial(port)
	}
	if err != nil {
		return err
	}
	defer c.Close()
	// Done when one side is: the other one gets closed.
	done := make(chan struct{}, 2)
	go func() { io.Copy(c, stream); done <- struct{}{} }()
	go func() { io.Copy(stream, c); done <- struct{}{} }()
	select {
	case <-done:
	case <-ctx.Done():
	}
	return nil
}

func (n *tabNode) servePortForward(w http.ResponseWriter, r *http.Request) {
	tp, _ := n.pod(w, r)
	if tp == nil {
		return
	}
	opts, err := portforward.NewV4Options(r)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	portforward.ServePortForward(w, r, forwarder{tp}, tp.name, string(tp.uid), opts,
		streamIdleTimeout, streamCreationTimeout, portforward.SupportedProtocols)
}
