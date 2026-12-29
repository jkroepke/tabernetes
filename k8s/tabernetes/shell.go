package main

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"maps"
	"os"
	"runtime/debug"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"syscall/js"

	"k8s.io/klog/v2"
	"k8s.io/kubectl/pkg/cmd/version"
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
	rc     bool     // has read ~/.bashrc
	comp   sync.Map // command -> the function that completes it, for "complete"

	// Background jobs, such as "k port-forward deploy/web 8080:80 &", outlive
	// their command line: Ctrl-C leaves them alone, "kill %1" ends one, exit
	// and the end of the tab all of them.
	stopJobs context.CancelFunc
	hasJobs  bool // a command line had a job
	code     int  // $? of the last command line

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
			"KUBECONFIG=/root/.kube/config", "HOSTNAME="+sess.name,
		)...)),
		interp.CallHandler(func(ctx context.Context, args []string) ([]string, error) {
			// "exec bash" reads a changed ~/.bashrc, like the new shell after exit
			if len(args) == 2 && args[0] == "exec" && (args[1] == "bash" || args[1] == "sh" || args[1] == "/bin/sh") {
				return []string{"exit", "0"}, nil
			}
			return renameCall(ctx, args)
		}),
		interp.OpenHandler(openHandler),
		interp.ProcSubstHandler(procSubst),
		interp.ExecHandlers(s.exec),
	)
	if err != nil {
		panic(err)
	}
	s.runner = r
	s.newJobs()
	return s
}

// newJobs gives the jobs of the next command lines a context of their own.
func (s *shell) newJobs() {
	ctx, cancel := context.WithCancel(context.Background())
	s.stopJobs, s.hasJobs = cancel, false
	interp.BackgroundContext(ctx)(s.runner)
}

// openHandler opens the files of redirects. /dev/stdout and the like are the
// streams of the shell.
func openHandler(ctx context.Context, path string, flag int, perm os.FileMode) (io.ReadWriteCloser, error) {
	hc := interp.HandlerCtx(ctx)
	switch path {
	case "/dev/stdin", "/dev/stdout", "/dev/tty":
		return stream{stdinOf(hc), hc.Stdout}, nil
	case "/dev/stderr":
		return stream{stdinOf(hc), hc.Stderr}, nil
	}
	f, err := interp.DefaultOpenHandler()(ctx, path, flag, perm)
	if err == nil && flag&(os.O_WRONLY|os.O_RDWR) != 0 {
		f = &redirect{f, path, hc.Stderr}
	}
	return f, err
}

// redirect says that a file is full. The commands end silently after a failed
// write, as after the end of a pipe.
type redirect struct {
	io.ReadWriteCloser
	path   string
	stderr io.Writer
}

func (r *redirect) Write(b []byte) (int, error) {
	n, err := r.ReadWriteCloser.Write(b)
	if errors.Is(err, syscall.ENOSPC) {
		fmt.Fprintf(r.stderr, "tabernetes: %s: %v\n", r.path, unwrap(err))
	}
	return n, err
}

type stream struct {
	io.Reader
	io.Writer
}

func (stream) Close() error { return nil }

// stdinArgs puts the stdin of kubectl and helm into a file when they are to
// open it by its name, as in "--from-file=key=/dev/stdin". The file goes with
// the command line.
func stdinArgs(ctx context.Context, hc interp.HandlerContext, args []string) ([]string, error) {
	const dev = "/dev/stdin"
	if !slices.ContainsFunc(args, func(a string) bool { return strings.HasSuffix(a, dev) }) {
		return args, nil
	}
	b, err := io.ReadAll(stdinOf(hc))
	if err != nil {
		return nil, err
	}
	dir, err := os.MkdirTemp("", "sh-")
	if err != nil {
		return nil, err
	}
	context.AfterFunc(ctx, func() { os.RemoveAll(dir) })
	args = slices.Clone(args)
	for i, a := range args {
		if a, ok := strings.CutSuffix(a, dev); ok {
			args[i] = a + dir + "/stdin"
		}
	}
	return args, os.WriteFile(dir+"/stdin", b, 0o600)
}

// procSubst keeps the output of <(command) in a file: there are no named
// pipes here. The shell waits for the command before it goes on (k8s/patch.go),
// and the file goes with the command line.
func procSubst(ctx context.Context, op syntax.ProcOperator) (*interp.ProcSubstFile, error) {
	if op != syntax.CmdIn {
		return nil, errors.New(">(...) is not supported")
	}
	f, err := os.CreateTemp("", "sh-fd-")
	if err != nil {
		return nil, err
	}
	context.AfterFunc(ctx, func() { os.Remove(f.Name()) })
	return &interp.ProcSubstFile{
		Path:         f.Name(),
		OpenSubshell: func(context.Context) (io.ReadWriteCloser, error) { return &substFile{bufio.NewWriter(f), f}, nil },
	}, nil
}

// substFile buffers what the command of <(command) writes: every write to a
// file is a call to JavaScript.
type substFile struct {
	*bufio.Writer
	f *os.File
}

func (*substFile) Read([]byte) (int, error) { return 0, io.EOF }
func (f *substFile) Close() error           { return errors.Join(f.Flush(), f.f.Close()) }

// incomplete reports whether src needs more lines, for example an open quote,
// a here-document or a loop without done.
func incomplete(src string) bool {
	_, err := syntax.NewParser().Parse(strings.NewReader(src), "")
	// An open here-document is not "incomplete" for the parser, but for an
	// interactive shell it is: the body comes with the next lines.
	return syntax.IsIncomplete(err) || (err != nil && strings.Contains(err.Error(), "unclosed here-document"))
}

// run executes src and returns the exit status of the last command. stdin is
// shellStdin, or what exec of the npm package got.
func (s *shell) run(src string, out, builtins js.Value, stdin io.Reader) int {
	w := jsWriter{fn: out, t: s.sess.term, stderr: true}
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
	countTurn()
	s.sess.term.setOutput(jsWriter{fn: out, t: s.sess.term})
	// exec of the npm package passes no builtins (or none of them, through
	// bridge.ts), and its output is no terminal: ls and jq then write no
	// colors, and nobody reads about jobs.
	hw := holdWriter{t: s.sess.term, capture: !isFunc(builtins, "history")}
	stderr := hw
	stderr.stderr = hw.capture
	s.reportJobs(ctx, hw) // else "kill %1" of this line ends one that is over
	// Commands get writers bound to their own context in exec: a background
	// job writes on after this line has ended.
	interp.StdIO(stdin, hw, stderr)(s.runner)

	if !s.rc {
		s.rc = true
		s.readRC(ctx, w)
	}
	syntax.Walk(f, func(n syntax.Node) bool {
		stmt, ok := n.(*syntax.Stmt)
		s.hasJobs = s.hasJobs || ok && stmt.Background
		return !s.hasJobs
	})
	code := 0
	for _, stmt := range f.Stmts { // the end of a file would run the EXIT trap
		err = s.runner.Run(ctx, stmt)
		code = 0
		if st, ok := errors.AsType[interp.ExitStatus](err); ok {
			code = int(st)
		} else if err != nil {
			if ctx.Err() == nil {
				fmt.Fprintf(w, "tabernetes: %v\n", err)
			}
			code = 1
			break
		}
		if ctx.Err() != nil || s.runner.Exited() {
			break
		}
	}
	if ctx.Err() != nil {
		code = 130
	}
	s.code = code
	switch {
	case s.runner.Exited():
		// "exit" starts a fresh shell, the cluster stays.
		s.stopJobs()
		s.runner.Reset()
		s.newJobs()
		s.rc = false
	case ctx.Err() == nil:
		s.reportJobs(ctx, hw)
	}
	return code
}

// reportJobs prints the jobs that are new or have ended, as Bash does before
// its prompt. $? stays the one of the command line.
func (s *shell) reportJobs(ctx context.Context, w holdWriter) {
	if !s.hasJobs {
		return
	}
	out := io.Writer(w)
	if w.capture {
		out = io.Discard
	}
	interp.StdIO(shellStdin, out, out)(s.runner)
	report, _ := syntax.NewParser().Parse(strings.NewReader(fmt.Sprintf("jobs -n; (exit %d)", s.code)), "")
	for _, stmt := range report.Stmts {
		s.runner.Run(ctx, stmt)
	}
}

// readRC runs ~/.bashrc before the first command line, so aliases and
// variables of the last visit are there again.
func (s *shell) readRC(ctx context.Context, w io.Writer) {
	const name = "/root/.bashrc"
	b, err := os.ReadFile(name)
	if err != nil {
		return
	}
	f, err := syntax.NewParser().Parse(bytes.NewReader(b), name)
	if err != nil {
		fmt.Fprintf(w, "tabernetes: %v\n", err)
		return
	}
	for _, stmt := range f.Stmts {
		s.runner.Run(ctx, stmt)
		if s.runner.Exited() {
			s.runner.Reset()
			return
		}
	}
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
// bash builtin. "help <builtin>" still goes to the builtin. history and complete
// are builtins that mvdan.cc/sh does not implement: the terminal keeps the
// command lines, and the Tab key asks kubectl and helm itself (complete.go).
func renameCall(_ context.Context, args []string) ([]string, error) {
	switch {
	case len(args) == 1 && args[0] == "help":
		return []string{"tabernetes-help"}, nil
	case len(args) > 0 && (args[0] == "history" || args[0] == "complete"):
		return append([]string{"tabernetes-" + args[0]}, args[1:]...), nil
	}
	return args, nil
}

// survive ends a command that panics, and not the control plane with it.
func survive(stderr io.Writer, name string, err *error) {
	if r := recover(); r != nil {
		klog.Errorf("%s panicked: %v\n%s", name, r, debug.Stack())
		fmt.Fprintf(stderr, "%s panicked: %v\n", name, r)
		*err = interp.ExitStatus(2)
	}
}

func (s *shell) exec(next interp.ExecHandlerFunc) interp.ExecHandlerFunc {
	var self interp.ExecHandlerFunc
	self = func(ctx context.Context, args []string) (err error) {
		hc := interp.HandlerCtx(ctx)
		hc.Stdout, hc.Stderr = ctxWriter{ctx, hc.Stdout}, ctxWriter{ctx, hc.Stderr}
		name := args[0]
		defer survive(hc.Stderr, name, &err)
		switch {
		case name == "tabernetes-help":
			return s.callJS(ctx, hc, "help", args[1:], self)
		case name == "tabernetes-history":
			return s.callJS(ctx, hc, "history", args[1:], self)
		case name == "tabernetes-complete":
			return s.completeCmd(hc, args[1:])
		case name == "helm":
			return s.helm(ctx, hc, args[1:])
		case name == "kubectl" || name == "k":
			return s.kubectl(ctx, hc, args[1:])
		case name == "kustomize":
			return s.kustomize(ctx, hc, args[1:])
		case name == "doom" && s.sess.hasExtra(name):
			return doomCmd(ctx, hc, args[1:], self)
		case name == "llm" && s.sess.hasExtra(name):
			return llmCmd(ctx, hc, args[1:])
		case interp.IsBuiltin(name):
			return runBuiltin(ctx, hc, args)
		case coreutils[name] != nil:
			return coreutils[name](ctx, hc, args[1:], self)
		case strings.Contains(name, "/"):
			return runFile(ctx, hc, args, self)
		case isFunc(s.jsBuiltins, name):
			return s.callJS(ctx, hc, name, args[1:], self)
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
	m := map[string]string{}
	for hint, names := range map[string]string{
		`the cluster already runs in this tab; "proxy <service>" opens a Service`:                                "minikube kind k3d k3s microk8s kubeadm",
		`there is no container engine; "kubectl run <name> --image=<image>" starts a container`:                  "docker podman nerdctl crictl ctr buildah",
		`programs run in pods; "kubectl exec <pod> -- ps" lists the ones of a pod, "kubectl top pods" their CPU`: "ps top htop pgrep pkill killall",
		`the network is the one of the pods; try "kubectl run -it --rm test --image=busybox -- sh"`:              "ping nslookup dig host nc telnet traceroute ip ifconfig ss netstat",
		`there are no packages here, "help" lists the commands`:                                                  "apt apt-get apk yum dnf brew snap pacman pip npm",
		`there is no systemd here, "logs" shows the log of the control plane`:                                    "systemctl service journalctl",
		`"curl -LO <url>" gets a file, "upload" one of your computer`:                                            "scp rsync ssh",
		`the editor is vi: "vi <file>"`:                                                                          "nano emacs pico ed code",
		`"kubectl run -it --rm test --image=python:alpine -- python3" runs it in a pod`:                          "python python3",
		`"kubectl config use-context <name>" does that`:                                                          "kubectx",
		`"kubectl config set-context --current --namespace=<name>" does that`:                                    "kubens",
		`"<command> --help" shows the options, "help" lists the commands`:                                        "man info",
	} {
		for _, n := range strings.Fields(names) {
			m[n] = hint
		}
	}
	return m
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
	args, err := stdinArgs(ctx, hc, args)
	if err != nil {
		return fail(hc, 1, "kubectl: %v", err)
	}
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

// kustomize runs the kustomize in kubectl.
func (s *shell) kustomize(ctx context.Context, hc interp.HandlerContext, args []string) error {
	if len(args) == 0 {
		args = []string{""}
	}
	switch args[0] {
	case "build":
		return s.kubectl(ctx, hc, append([]string{"kustomize"}, args[1:]...))
	case "version":
		v, ok := version.GetKustomizeModVersion()
		if !ok {
			v = "(devel)"
		}
		fmt.Fprintln(hc.Stdout, v)
		return nil
	}
	return fail(hc, 1, `kustomize: only "build" and "version" are here; "vi kustomization.yaml" edits the file`)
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

func isFunc(o js.Value, name string) bool {
	return o.Type() == js.TypeObject && o.Get(name).Type() == js.TypeFunction
}

// callJS runs a builtin of the terminal: fn(args, {write, stdin, dir, exec}) -> Promise.
func (s *shell) callJS(ctx context.Context, hc interp.HandlerContext, name string, args []string, exec interp.ExecHandlerFunc) error {
	if !isFunc(s.jsBuiltins, name) { // exec of the npm package has no terminal
		fmt.Fprintf(hc.Stderr, "tabernetes: %s: works only in the terminal\n", name)
		return interp.ExitStatus(127)
	}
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
	run := s.execJS(ctx, hc, exec)
	c.Set("exec", run)
	v, err := await(ctx, s.jsBuiltins.Get(name).Invoke(js.ValueOf(jsArgs), c))
	if !errors.Is(err, context.Canceled) {
		write.Release() // a canceled builtin may still write
		run.Release()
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

// execJS runs command lines for a builtin that is itself a command of the shell, which
// is busy with it: exec(src, out, stdin) -> {done: Promise<number>, cancel()}. They run in a
// child of the shell. Without out, they are a part of the command: their output goes
// where its own goes, and Ctrl-C ends them. With out(chunk, isError), they belong to a call of
// the page (exec of the npm package), which has a cancel of its own.
func (s *shell) execJS(ctx context.Context, hc interp.HandlerContext, exec interp.ExecHandlerFunc) js.Func {
	return js.FuncOf(func(_ js.Value, a []js.Value) any {
		std, parent := stdio{strings.NewReader(""), hc.Stdout, hc.Stderr}, ctx
		if len(a) > 1 && a[1].Type() == js.TypeFunction {
			std.out, std.err = jsWriter{fn: a[1]}, jsWriter{fn: a[1], stderr: true}
			parent = context.WithValue(context.Background(), sessionKey{}, s.sess)
		}
		if len(a) > 2 && a[2].Truthy() {
			std.in = bytes.NewReader(bytesOf(a[2]))
		}
		src := a[0].String()
		ctx, cancel := context.WithCancel(parent)
		stop := js.FuncOf(func(js.Value, []js.Value) any { cancel(); return nil })
		done := promise(func() (any, error) {
			defer cancel()
			code, err := childStatus(child{name: "tabernetes", src: src, params: []string{"--"}, stdio: std}.run(ctx, hc, exec))
			if ctx.Err() != nil {
				return 130, nil
			}
			return code, err
		})
		return map[string]any{"done": done, "cancel": stop}
	})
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
