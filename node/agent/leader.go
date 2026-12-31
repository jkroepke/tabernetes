package main

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"
)

// "tabernetes leader <lease> <command>" is for a DaemonSet of which one pod may
// work at a time: local-path-provisioner, which cannot agree on one itself
// (k8s/tabernetes/addons/local-path-storage.yaml). It waits for the Lease, as
// client-go does, and runs the command while its pod holds it.
//
// The command ends before another pod can have the Lease: the
// provisioner deletes a volume that it cannot register for 40 seconds, and by then
// the volume may belong to a pod that the next provisioner made it for.

const serviceAccountDir = "/var/run/secrets/kubernetes.io/serviceaccount"

type leaseTimes struct {
	every    time.Duration // between two renewals, and between two looks of a pod that waits
	deadline time.Duration // without a renewal, the command ends
	expires  time.Duration // without a renewal, another pod takes the Lease
}

// deadline and the timeout of a request are together less than expires
var defaultLeaseTimes = leaseTimes{every: 10 * time.Second, deadline: 18 * time.Second, expires: 30 * time.Second}

type lease struct {
	APIVersion string         `json:"apiVersion"`
	Kind       string         `json:"kind"`
	Metadata   map[string]any `json:"metadata"`
	Spec       leaseSpec      `json:"spec"`
}

type leaseSpec struct {
	HolderIdentity       string `json:"holderIdentity,omitempty"`
	LeaseDurationSeconds int    `json:"leaseDurationSeconds,omitempty"`
	AcquireTime          string `json:"acquireTime,omitempty"`
	RenewTime            string `json:"renewTime,omitempty"`
	LeaseTransitions     int    `json:"leaseTransitions,omitempty"`
}

type elector struct {
	client    *http.Client
	server    string // https://100.80.0.1:6443
	token     func() (string, error)
	namespace string
	name      string // of the Lease
	id        string // the name of this pod
	times     leaseTimes

	held    *lease    // as the kube-apiserver has it, while this pod holds it
	renewed time.Time // before the last request that got or renewed it
	seen    leaseSpec // of another pod
	since   time.Time // when seen was new
}

var errLeaseLost = errors.New("another pod has the lease")

// call sends in and reads the answer into out. status is 0 without an answer.
func (e *elector) call(ctx context.Context, method, path string, in, out any) (status int, err error) {
	ctx, cancel := context.WithTimeout(ctx, e.times.every/2)
	defer cancel()
	var body io.Reader
	if in != nil {
		b, err := json.Marshal(in)
		if err != nil {
			return 0, err
		}
		body = bytes.NewReader(b)
	}
	req, err := http.NewRequestWithContext(ctx, method, e.server+path, body)
	if err != nil {
		return 0, err
	}
	token, err := e.token()
	if err != nil {
		return 0, err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	resp, err := e.client.Do(req)
	if err != nil {
		return 0, err
	}
	defer resp.Body.Close()
	b, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return 0, err
	}
	if resp.StatusCode/100 != 2 {
		return resp.StatusCode, fmt.Errorf("%s %s: %s", method, path, resp.Status)
	}
	if out != nil {
		err = json.Unmarshal(b, out)
	}
	return resp.StatusCode, err
}

func (e *elector) leases() string {
	return "/apis/coordination.k8s.io/v1/namespaces/" + e.namespace + "/leases"
}

// acquire tries once to get the Lease.
func (e *elector) acquire(ctx context.Context) (bool, error) {
	start, now := time.Now(), time.Now().UTC().Format("2006-01-02T15:04:05.000000Z07:00")
	mine := leaseSpec{HolderIdentity: e.id, LeaseDurationSeconds: int(e.times.expires / time.Second), AcquireTime: now, RenewTime: now}
	var l, got lease
	status, err := e.call(ctx, http.MethodGet, e.leases()+"/"+e.name, nil, &l)
	switch {
	case status == http.StatusNotFound:
		l = lease{APIVersion: "coordination.k8s.io/v1", Kind: "Lease", Metadata: map[string]any{"name": e.name, "namespace": e.namespace}, Spec: mine}
		status, err = e.call(ctx, http.MethodPost, e.leases(), l, &got)
	case err != nil:
		return false, err
	default:
		if free, err := e.free(ctx, l.Spec); !free {
			return false, err
		}
		mine.LeaseTransitions = l.Spec.LeaseTransitions + 1
		// with the resourceVersion of l: of two pods, one gets it
		l.Spec = mine
		status, err = e.call(ctx, http.MethodPut, e.leases()+"/"+e.name, l, &got)
	}
	if status == http.StatusConflict {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	e.held, e.renewed = &got, start
	return true, nil
}

// free tells whether this pod may take the Lease from its holder.
func (e *elector) free(ctx context.Context, s leaseSpec) (bool, error) {
	if s.HolderIdentity == "" || s.HolderIdentity == e.id { // this pod before its container restarted
		return true, nil
	}
	if s != e.seen {
		first := e.seen.HolderIdentity != s.HolderIdentity
		e.seen, e.since = s, time.Now()
		if !first {
			return false, nil // it works
		}
	} else if time.Since(e.since) > e.times.expires {
		return true, nil
	}
	// The token of a pod ends with the pod (the kube-apiserver remembers it for 10
	// seconds), so one that is deleted does nothing anymore, also where it still runs. After a reload of the page nobody has to wait.
	status, err := e.call(ctx, http.MethodGet, "/api/v1/namespaces/"+e.namespace+"/pods/"+s.HolderIdentity, nil, nil)
	if status == http.StatusNotFound {
		return true, nil
	}
	return false, err
}

// renew says that this pod is still there.
func (e *elector) renew(ctx context.Context) error {
	start := time.Now()
	ctx, cancel := context.WithTimeout(ctx, e.times.every/2) // for all of it, because the deadline waits for it
	defer cancel()
	l := *e.held
	l.Spec.RenewTime = start.UTC().Format("2006-01-02T15:04:05.000000Z07:00")
	var got lease
	status, err := e.call(ctx, http.MethodPut, e.leases()+"/"+e.name, l, &got)
	if status == http.StatusConflict {
		// from another pod, or from this one, when the answer to a renewal got lost
		status, err = e.call(ctx, http.MethodGet, e.leases()+"/"+e.name, nil, &got)
		if status == http.StatusNotFound { // the page was reloaded, and its snapshot is older than the Lease
			return errLeaseLost
		}
		if err != nil {
			return err
		}
		if got.Spec.HolderIdentity != e.id {
			return errLeaseLost
		}
		now := got
		e.held, l.Metadata, got = &now, now.Metadata, lease{}
		status, err = e.call(ctx, http.MethodPut, e.leases()+"/"+e.name, l, &got)
	}
	if status == http.StatusNotFound {
		return errLeaseLost
	}
	if err != nil {
		return err
	}
	e.held, e.renewed = &got, start
	return nil
}

// release gives the Lease back, so that the next pod does not wait until it expires.
func (e *elector) release() {
	l := *e.held
	l.Spec.HolderIdentity = ""
	if _, err := e.call(context.Background(), http.MethodPut, e.leases()+"/"+e.name, l, nil); err != nil {
		log.Printf("giving the lease back: %v", err)
	}
}

// late tells whether the last renewal is too long ago. The monotonic clock
// stands still while a computer sleeps, so the wall clock counts, too.
func (e *elector) late() bool {
	wall := time.Now().Round(0).Sub(e.renewed.Round(0))
	return time.Since(e.renewed) > e.times.deadline || wall > e.times.deadline
}

// run waits for the Lease and runs the command until it ends, ctx ends or the
// Lease is lost.
func (e *elector) run(ctx context.Context, command *exec.Cmd) error {
	for said := ""; ; {
		ok, err := e.acquire(ctx)
		if ok {
			break
		}
		if now := fmt.Sprintf("waiting for the lease %s of %s", e.name, e.seen.HolderIdentity); err != nil {
			log.Printf("asking for the lease %s: %v", e.name, err)
		} else if now != said {
			log.Print(now)
			said = now
		}
		select {
		case <-ctx.Done():
			return nil
		case <-time.After(e.times.every):
		}
	}
	log.Printf("%s has the lease %s", e.id, e.name)
	if err := command.Start(); err != nil {
		e.release()
		return err
	}
	ended := make(chan error, 1)
	go func() { ended <- command.Wait() }()
	kill := func() {
		_ = command.Process.Kill()
		<-ended
	}
	tick := time.NewTicker(e.times.every / 10)
	defer tick.Stop()
	next := e.renewed.Add(e.times.every)
	for {
		select {
		case err := <-ended:
			e.release()
			return fmt.Errorf("%s ended: %v", command.Path, err)
		case <-ctx.Done():
			_ = command.Process.Signal(syscall.SIGTERM)
			select {
			case <-ended:
			case <-time.After(e.times.every / 2):
				kill()
			}
			if !e.late() {
				e.release()
			}
			return nil
		case <-tick.C:
		}
		if e.late() {
			kill()
			return fmt.Errorf("no renewal of the lease %s for %s", e.name, e.times.deadline)
		}
		if time.Now().Before(next) {
			continue
		}
		switch err := e.renew(ctx); {
		case errors.Is(err, errLeaseLost):
			kill()
			return err
		case err != nil && ctx.Err() == nil:
			log.Printf("renewing the lease %s: %v", e.name, err)
			next = time.Now().Add(e.times.every / 5)
		default:
			next = e.renewed.Add(e.times.every)
		}
	}
}

// runLeader is the subcommand. It ends with the command, and the kubelet starts its container again.
func runLeader(args []string) error {
	if len(args) < 2 {
		return errors.New("usage: tabernetes leader <lease> <command> [arguments]")
	}
	ca, err := os.ReadFile(filepath.Join(serviceAccountDir, "ca.crt"))
	if err != nil {
		return err
	}
	cas := x509.NewCertPool()
	cas.AppendCertsFromPEM(ca)
	namespace, err := os.ReadFile(filepath.Join(serviceAccountDir, "namespace"))
	if err != nil {
		return err
	}
	id, err := os.Hostname() // the name of the pod
	if err != nil {
		return err
	}
	e := &elector{
		client: &http.Client{Transport: &http.Transport{TLSClientConfig: &tls.Config{RootCAs: cas}}},
		server: "https://" + net.JoinHostPort(os.Getenv("KUBERNETES_SERVICE_HOST"), os.Getenv("KUBERNETES_SERVICE_PORT")),
		token: func() (string, error) { // the kubelet writes a new one now and then
			b, err := os.ReadFile(filepath.Join(serviceAccountDir, "token"))
			return strings.TrimSpace(string(b)), err
		},
		namespace: strings.TrimSpace(string(namespace)),
		name:      args[0],
		id:        id,
		times:     defaultLeaseTimes,
	}
	ctx, cancel := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer cancel()
	command := exec.Command(args[1], args[2:]...)
	command.Stdout, command.Stderr = os.Stdout, os.Stderr
	return e.run(ctx, command)
}
