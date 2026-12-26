package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"maps"
	"os"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"syscall/js"

	"mvdan.cc/sh/v3/expand"
	"mvdan.cc/sh/v3/interp"
	"mvdan.cc/sh/v3/syntax"
)

// shell is the POSIX shell of the browser terminal. It is mvdan.cc/sh, a shell
// interpreter written in Go, so it runs in the same wasm binary and sees the
// same in-memory file system as the control plane. There are no processes:
// every command is a Go function (kubectl, coreutils) or a JS function
// (join, accept, logs, ...).
type shell struct {
	sess   *session
	mu     sync.Mutex
	runner *interp.Runner
	cancel context.CancelFunc

	// set for the duration of one run
	jsBuiltins js.Value
}

func newShell(sess *session) *shell {
	s := &shell{sess: sess}
	r, err := interp.New(
		interp.Interactive(true),
		interp.Dir("/root"),
		interp.Env(expand.ListEnviron(append(os.Environ(),
			"HOME=/root", "USER=root", "PATH=/usr/bin:/bin", "SHELL=/bin/sh", "TERM=xterm-256color",
			"KUBECONFIG=/root/.kube/config",
		)...)),
		interp.CallHandler(renameCall),
		interp.OpenHandler(openHandler),
		interp.ExecHandlers(s.exec),
	)
	if err != nil {
		panic(err)
	}
	s.runner = r
	return s
}

// openHandler adds /dev/null, which the in-memory file system does not have.
func openHandler(ctx context.Context, path string, flag int, perm os.FileMode) (io.ReadWriteCloser, error) {
	if path == "/dev/null" {
		return devNull{}, nil
	}
	return interp.DefaultOpenHandler()(ctx, path, flag, perm)
}

type devNull struct{}

func (devNull) Read([]byte) (int, error)    { return 0, io.EOF }
func (devNull) Write(b []byte) (int, error) { return len(b), nil }
func (devNull) Close() error                { return nil }

// incomplete reports whether src needs more lines, for example an open quote,
// a here-document or a loop without done.
func incomplete(src string) bool {
	_, err := syntax.NewParser().Parse(strings.NewReader(src), "")
	// An open here-document is not "incomplete" for the parser, but for an
	// interactive shell it is: the body comes with the next lines.
	return syntax.IsIncomplete(err) || (err != nil && strings.Contains(err.Error(), "unclosed here-document"))
}

// run executes src and returns the exit status of the last command.
func (s *shell) run(src string, out js.Value, builtins js.Value) int {
	w := jsWriter{out, s.sess.term}
	f, err := syntax.NewParser().Parse(strings.NewReader(src), "")
	if err != nil {
		fmt.Fprintf(w, "tabernetes: %v\n", err)
		return 2
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	ctx, cancel := context.WithCancel(context.WithValue(context.Background(), sessionKey{}, s.sess))
	defer cancel()
	s.cancel, s.jsBuiltins = cancel, builtins
	s.sess.term.setOutput(w)
	// exec of the npm package passes no builtins, and its output is no
	// terminal: ls and jq then write no colors.
	hw := holdWriter{s.sess.term, builtins.Type() != js.TypeObject}
	// Commands get writers bound to their own context in exec: a background
	// job writes on after this line has ended.
	interp.StdIO(shellStdin, hw, hw)(s.runner)

	err = s.runner.Run(ctx, f)
	code := 0
	if st, ok := interp.IsExitStatus(err); ok {
		code = int(st)
	} else if err != nil {
		if ctx.Err() == nil {
			fmt.Fprintf(w, "tabernetes: %v\n", err)
		}
		code = 1
	}
	if ctx.Err() != nil {
		code = 130
	}
	if s.runner.Exited() {
		// "exit" starts a fresh shell, the cluster stays.
		s.sess.jobs.stopAll()
		s.runner.Reset()
	}
	return code
}

func (s *shell) dir() string { return s.runner.Dir }

// shellBuiltins are the builtins of mvdan.cc/sh worth listing in "help".
// interp.IsBuiltin filters out any that a newer version drops.
var shellBuiltins = []string{
	"alias", "cd", "echo", "eval", "exit", "export", "false", "printf", "pwd",
	"jobs", "kill", "read", "set", "shift", "source", "test", "true", "type", "unset", "wait",
}

// commands lists the Go commands for the help text of the terminal.
func commands() map[string]any {
	var tools, builtins []any
	for _, name := range slices.Sorted(maps.Keys(coreutils)) {
		tools = append(tools, name)
	}
	for _, name := range shellBuiltins {
		if interp.IsBuiltin(name) {
			builtins = append(builtins, name)
		}
	}
	return map[string]any{"tools": tools, "builtins": builtins}
}

// stop cancels the running command line (Ctrl-C).
func (s *shell) stop() {
	if c := s.cancel; c != nil {
		c()
	}
}

// renameCall renames the bare "help" so it reaches the terminal help instead of the
// bash builtin. "help <builtin>" still goes to the builtin. jobs and kill are
// builtins mvdan.cc/sh does not implement, tabernetes does (jobs.go). history is
// one, too: the terminal keeps the command lines.
func renameCall(_ context.Context, args []string) ([]string, error) {
	switch {
	case len(args) == 1 && args[0] == "help":
		return []string{"tabernetes-help"}, nil
	case len(args) > 0 && (args[0] == "jobs" || args[0] == "kill" || args[0] == "history"):
		return append([]string{"tabernetes-" + args[0]}, args[1:]...), nil
	}
	return args, nil
}

func (s *shell) exec(next interp.ExecHandlerFunc) interp.ExecHandlerFunc {
	var self interp.ExecHandlerFunc
	self = func(ctx context.Context, args []string) error {
		hc := interp.HandlerCtx(ctx)
		hc.Stdout, hc.Stderr = ctxWriter{ctx, hc.Stdout}, ctxWriter{ctx, hc.Stderr}
		name := args[0]
		switch {
		case name == "tabernetes-jobs":
			return s.sess.jobs.jobsCmd(hc)
		case name == "tabernetes-kill":
			return s.sess.jobs.killCmd(hc, args[1:])
		case name == "tabernetes-help":
			return s.callJS(ctx, hc, "help", args[1:])
		case name == "tabernetes-history":
			return s.callJS(ctx, hc, "history", args[1:])
		case name == "helm":
			return s.helm(ctx, hc, args[1:])
		case name == "kubectl" || name == "k":
			return s.kubectl(ctx, hc, args[1:])
		case name == "doom":
			return doomCmd(ctx, hc, args[1:], self)
		case name == "llm":
			return llmCmd(ctx, hc, args[1:])
		case interp.IsBuiltin(name):
			return runBuiltin(ctx, hc, args)
		case coreutils[name] != nil:
			return coreutils[name](ctx, hc, args[1:], self)
		case strings.Contains(name, "/"):
			return runFile(ctx, hc, args, self)
		case s.jsBuiltins.Type() == js.TypeObject && s.jsBuiltins.Get(name).Type() == js.TypeFunction:
			return s.callJS(ctx, hc, name, args[1:])
		}
		hint := `try "help"`
		if h := missing[name]; h != "" {
			hint = h
		}
		fmt.Fprintf(hc.Stderr, "tabernetes: %s: command not found (%s)\n", name, hint)
		return interp.ExitStatus(127)
	}
	return self
}

// missing says what to do instead of commands that guides about Kubernetes use.
var missing = func() map[string]string {
	const (
		cluster = `the cluster already runs in this tab; "proxy <service>" opens a Service`
		engine  = `there is no container engine; "kubectl run <name> --image=<image>" starts a container`
	)
	return map[string]string{
		"minikube": cluster, "kind": cluster, "k3d": cluster, "kubeadm": cluster,
		"docker": engine, "podman": engine, "nerdctl": engine, "crictl": engine,
	}
}()

// runBuiltin runs a builtin of the shell that another command starts: "xargs
// echo".
func runBuiltin(ctx context.Context, hc interp.HandlerContext, args []string) error {
	err := hc.Builtin(ctx, args)
	if err == nil {
		return nil
	}
	var code int
	if _, scanErr := fmt.Sscanf(err.Error(), "builtin exit status %d", &code); scanErr == nil {
		return exitCode(code)
	}
	return err
}

func (s *shell) kubectl(ctx context.Context, hc interp.HandlerContext, args []string) error {
	// kubectl resolves -f and --kubeconfig against the process directory.
	if err := os.Chdir(hc.Dir); err != nil {
		fmt.Fprintf(hc.Stderr, "kubectl: %v\n", err)
		return interp.ExitStatus(1)
	}
	if fromTerminal(hc.Stdin) && wantsTTY(args) {
		return kubectlTTY(ctx, hc, args)
	}
	if kubectlVerb(args) == "edit" {
		// vi runs on the terminal of this tab (editor.InProcess, vi.go)
		release, err := ownTTY(ctx, hc.Stderr)
		if err != nil {
			return interp.ExitStatus(130)
		}
		defer release()
		editTerm.Store(s.sess.term)
		defer editTerm.Store(nil)
	}
	if a, ok := interactiveExec(args); ok && fromTerminal(hc.Stdin) {
		return exitCode(execLines(ctx, a))
	}
	cmdCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	out := &pipeEnd{w: hc.Stdout, closed: cancel}
	done := make(chan int, 1)
	go func() { done <- runKubectl(cmdCtx, args, hc.Stdin, out, muted{hc.Stderr, out}) }()
	select {
	case code := <-done:
		if out.broken.Load() {
			code = 141
		}
		return exitCode(code)
	case <-cmdCtx.Done():
		if ctx.Err() == nil {
			return interp.ExitStatus(141)
		}
		// kubectl notices on its next write; don't wait for that.
		return interp.ExitStatus(130)
	}
}

// pipeEnd is the stdout of a command that gets no SIGPIPE: when the reader is
// gone ("kubectl logs -f web | head -3"), closed ends the command, and what it
// then says about it is dropped.
type pipeEnd struct {
	w      io.Writer
	closed func()
	broken atomic.Bool
}

func (p *pipeEnd) Write(b []byte) (int, error) {
	n, err := p.w.Write(b)
	if errors.Is(err, io.ErrClosedPipe) {
		p.broken.Store(true)
		p.closed()
	}
	return n, err
}

type muted struct {
	io.Writer
	out *pipeEnd
}

func (m muted) Write(b []byte) (int, error) {
	if m.out.broken.Load() {
		return len(b), nil
	}
	return m.Writer.Write(b)
}

// kubectlVerb is the first argument of kubectl that is no flag. A flag with
// a value in the next argument (-n default) may hide it; that is fine for
// what it is used for.
func kubectlVerb(args []string) string {
	for _, a := range args {
		if !strings.HasPrefix(a, "-") {
			return a
		}
	}
	return ""
}

// callJS runs a builtin of the terminal: fn(args, {write, stdin, dir}) -> Promise.
func (s *shell) callJS(ctx context.Context, hc interp.HandlerContext, name string, args []string) error {
	stdin := ""
	if hc.Stdin != nil {
		b, _ := io.ReadAll(hc.Stdin)
		stdin = string(b)
	}
	jsArgs := make([]any, len(args))
	for i, a := range args {
		jsArgs[i] = a
	}
	// The builtin writes from JavaScript, so the write must not wait for the
	// flow control of the terminal (ctxWriter): the tab could not answer
	// while Go blocks the event loop.
	out := hc.Stdout
	if w, ok := out.(ctxWriter); ok {
		out = w.w
	}
	write := js.FuncOf(func(this js.Value, a []js.Value) any {
		if len(a) > 0 && ctx.Err() == nil {
			io.WriteString(out, a[0].String())
		}
		return nil
	})
	c := js.Global().Get("Object").New()
	c.Set("write", write)
	c.Set("stdin", stdin)
	c.Set("dir", hc.Dir)
	v, err := await(ctx, s.jsBuiltins.Get(name).Invoke(js.ValueOf(jsArgs), c))
	if !errors.Is(err, context.Canceled) {
		write.Release() // a canceled builtin may still write
	}
	if err != nil {
		if !errors.Is(err, context.Canceled) {
			fmt.Fprintf(hc.Stderr, "%s: %v\n", name, err)
		}
		return interp.ExitStatus(1)
	}
	if v.Type() == js.TypeNumber {
		return exitCode(v.Int())
	}
	return nil
}

func exitCode(code int) error {
	if code == 0 {
		return nil
	}
	return interp.ExitStatus(uint8(code))
}

// jsError is the reason of a rejected Promise, which may be any value or none.
func jsError(a []js.Value) error {
	if len(a) == 0 {
		return errors.New("undefined")
	}
	if a[0].Type() == js.TypeObject && a[0].Get("message").Type() == js.TypeString {
		return errors.New(a[0].Get("message").String())
	}
	return errors.New(js.Global().Get("String").Invoke(a[0]).String())
}

// await waits for v if it is a Promise.
func await(ctx context.Context, v js.Value) (js.Value, error) {
	if v.Type() != js.TypeObject || v.Get("then").Type() != js.TypeFunction {
		return v, nil
	}
	type result struct {
		v   js.Value
		err error
	}
	ch := make(chan result, 1)
	ok := js.FuncOf(func(this js.Value, a []js.Value) any {
		ch <- result{v: a[0]}
		return nil
	})
	fail := js.FuncOf(func(this js.Value, a []js.Value) any {
		ch <- result{err: jsError(a)}
		return nil
	})
	v.Call("then", ok, fail)
	select {
	case r := <-ch:
		ok.Release()
		fail.Release()
		return r.v, r.err
	case <-ctx.Done():
		// The promise may still settle later, so the callbacks stay alive.
		return js.Undefined(), ctx.Err()
	}
}
