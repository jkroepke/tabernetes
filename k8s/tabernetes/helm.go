package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"
	"syscall/js"

	helmcmd "helm.sh/helm/v4/pkg/cmd"
	"mvdan.cc/sh/v3/expand"
	"mvdan.cc/sh/v3/interp"
)

// helm is a process of its own everywhere else. Here its settings, its logger
// and its streams are the ones of the package, so one runs at a time.
var helmOwner = make(chan struct{}, 1)

func (s *shell) helm(ctx context.Context, hc interp.HandlerContext, args []string) error {
	args, err := stdinArgs(ctx, hc, args)
	if err != nil {
		return fail(hc, 1, "helm: %v", err)
	}
	select {
	case helmOwner <- struct{}{}:
	default:
		fmt.Fprintln(hc.Stderr, "waiting for another helm to end...")
		select {
		case helmOwner <- struct{}{}:
		case <-ctx.Done():
			return interp.ExitStatus(130)
		}
	}
	cmdCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	out := &pipeEnd{w: afterCancel(hc.Stdout), closed: cancel}
	process := s.helmProcess(hc.Env)
	process.Stdin, process.Stdout, process.Stderr = stdinOf(hc), out, muted{afterCancel(hc.Stderr), out}
	if fromTerminal(hc.Stdin) {
		process.Stdin = strings.NewReader("") // no prompts
	}
	done := startHelm(cmdCtx, hc.Dir, args, process, isTerminal(hc.Stdout))
	select {
	case code := <-done:
		if out.broken.Load() {
			code = 141
		}
		return exitCode(code)
	case <-cmdCtx.Done():
		// helm install and upgrade end on their own on Ctrl-C, and say so.
		if helmcmd.Interrupt() {
			return exitCode(<-done)
		}
		if ctx.Err() == nil {
			return interp.ExitStatus(141)
		}
		return interp.ExitStatus(130)
	}
}

// helmProcess is what a helm with the environment env gets, without its streams.
func (s *shell) helmProcess(env expand.Environ) helmcmd.Process {
	vars := map[string]string{}
	for _, kv := range exported(env) {
		k, v, _ := strings.Cut(kv, "=")
		vars[k] = v
	}
	var mirrors js.Value
	if s.sess != nil && s.sess.host.Get("vm").Type() == js.TypeObject {
		mirrors = s.sess.host.Get("vm").Get("registry")
	}
	return helmcmd.Process{
		Env:      func(name string) (string, bool) { v, ok := vars[name]; return v, ok },
		HTTP:     chartRepository{},
		Registry: chartRegistry{mirrors},
	}
}

// startHelm runs helm in dir and then gives helmOwner back, which the caller took.
func startHelm(ctx context.Context, dir string, args []string, p helmcmd.Process, colors bool) <-chan int {
	done := make(chan int, 1)
	go func() {
		code := 2
		defer func() {
			if r := recover(); r != nil {
				fmt.Fprintf(p.Stderr, "helm panicked: %v\n", r)
			}
			<-helmOwner
			done <- code
		}()
		// helm resolves charts and values files against the process directory.
		if err := os.Chdir(dir); err != nil {
			fmt.Fprintf(p.Stderr, "helm: %v\n", err)
			code = 1
			return
		}
		code = helmcmd.Run(ctx, args, p, colors)
	}()
	return done
}

// completeHelm is helm __complete. While another helm runs, it offers nothing.
func (s *shell) completeHelm(ctx context.Context, args []string, out io.Writer) {
	select {
	case helmOwner <- struct{}{}:
	default:
		return
	}
	var buf bytes.Buffer
	p := s.helmProcess(s.runner.Env)
	p.Stdin, p.Stdout, p.Stderr = strings.NewReader(""), &buf, io.Discard
	select {
	case <-startHelm(ctx, s.dir(), args, p, false):
		out.Write(buf.Bytes())
	case <-ctx.Done(): // it goes on without a reader until its request ends
	}
}

// afterCancel is w for a command that still has to say something after Ctrl-C.
func afterCancel(w io.Writer) io.Writer {
	if c, ok := w.(ctxWriter); ok {
		return c.w
	}
	return w
}

// fetchRequest is r for fetch() of the browser: a User-Agent would only make it
// ask the server if it may be sent (a CORS preflight).
func fetchRequest(r *http.Request) *http.Request {
	r = r.Clone(r.Context())
	r.Header.Del("User-Agent")
	return r
}

// chartRepository sends the requests of helm to chart repositories.
type chartRepository struct{}

func (chartRepository) RoundTrip(r *http.Request) (*http.Response, error) {
	r = fetchRequest(r)
	if inWasm(r.URL.Hostname()) {
		return wasmClient.Transport.RoundTrip(r)
	}
	resp, err := http.DefaultTransport.RoundTrip(r)
	if err != nil && r.Context().Err() == nil {
		err = fmt.Errorf("%w (%s must allow CORS requests; if it does not, use the chart from an OCI registry, or download it and drop it on the terminal)", err, r.URL.Host)
	}
	return resp, err
}

// chartRegistry sends the requests of helm to OCI registries through the
// mirrors of the page, like the image pulls (mirrorOf in
// wasmkernel/api/images.mjs): mirrors is a URL per registry, or the one of
// Docker Hub.
type chartRegistry struct{ mirrors js.Value }

func (t chartRegistry) RoundTrip(r *http.Request) (*http.Response, error) {
	if inWasm(r.URL.Hostname()) {
		return wasmClient.Transport.RoundTrip(r)
	}
	domain := r.URL.Host
	if domain == "registry-1.docker.io" || domain == "index.docker.io" {
		domain = "docker.io"
	}
	r = fetchRequest(r)
	mirror, headers, err := t.mirror(domain)
	if err != nil {
		return nil, err
	}
	if mirror != nil {
		r.URL.Scheme, r.URL.Host, r.Host = mirror.Scheme, mirror.Host, ""
		r.URL.Path = strings.TrimRight(mirror.Path, "/") + r.URL.Path
		for k, v := range headers {
			r.Header.Set(k, v)
		}
	}
	resp, err := fetchManifest(r)
	switch {
	case err == nil || r.Context().Err() != nil:
		return resp, err
	case mirror == nil:
		return nil, fmt.Errorf("%w (the page has no registry mirror for %s, and it is unreachable or sends no CORS headers)", err, domain)
	}
	return nil, fmt.Errorf("%w (registry mirror unreachable)", err)
}

// mirror returns the URL of the mirror of a registry and the headers for it. A
// login in the URL becomes a header, because fetch() refuses such a URL.
func (t chartRegistry) mirror(domain string) (*url.URL, map[string]string, error) {
	m := t.mirrors
	switch m.Type() {
	case js.TypeObject:
		m = m.Get(domain)
	case js.TypeString:
		if domain != "docker.io" {
			return nil, nil, nil
		}
	}
	headers := map[string]string{}
	if m.Type() == js.TypeObject {
		if h := m.Get("headers"); h.Type() == js.TypeObject {
			keys := js.Global().Get("Object").Call("keys", h)
			for i := range keys.Length() {
				headers[keys.Index(i).String()] = h.Get(keys.Index(i).String()).String()
			}
		}
		m = m.Get("url")
	}
	if m.Type() != js.TypeString {
		return nil, nil, nil
	}
	u, err := url.Parse(m.String())
	if err != nil {
		return nil, nil, fmt.Errorf("registry mirror for %s: %w", domain, err)
	}
	if u.User != nil {
		if _, ok := headers["Authorization"]; !ok {
			password, _ := u.User.Password()
			headers["Authorization"] = "Basic " + base64.StdEncoding.EncodeToString([]byte(u.User.Username()+":"+password))
		}
	}
	return u, headers, nil
}

// fetchManifest is fetch(), with the digest of a manifest: a page only sees
// the header with it when the registry exposes it, and helm needs it for the
// HEAD request that turns a tag into a digest.
func fetchManifest(r *http.Request) (*http.Response, error) {
	const digest = "Docker-Content-Digest"
	resp, err := http.DefaultTransport.RoundTrip(r)
	if err != nil || r.Method != http.MethodHead || resp.StatusCode != http.StatusOK ||
		resp.Header.Get(digest) != "" || !strings.Contains(r.URL.Path, "/manifests/") {
		return resp, err
	}
	resp.Body.Close()
	r = r.Clone(r.Context())
	r.Method = http.MethodGet
	if resp, err = http.DefaultTransport.RoundTrip(r); err != nil || resp.StatusCode != http.StatusOK {
		return resp, err
	}
	b, err := io.ReadAll(resp.Body)
	resp.Body.Close()
	if err != nil {
		return nil, err
	}
	sum := sha256.Sum256(b)
	resp.Header.Set(digest, "sha256:"+hex.EncodeToString(sum[:]))
	resp.ContentLength = int64(len(b))
	resp.Body = io.NopCloser(bytes.NewReader(nil))
	return resp, nil
}
