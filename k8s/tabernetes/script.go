package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"slices"
	"strconv"
	"strings"
	"time"

	"mvdan.cc/sh/v3/expand"
	"mvdan.cc/sh/v3/interp"
	"mvdan.cc/sh/v3/syntax"
)

// Commands that run other commands: sh, ./script.sh, watch and timeout.

type stdio struct {
	in       io.Reader
	out, err io.Writer
}

// child is a shell of its own for src, like a child process: it starts with
// the exported variables and the directory of hc, and changes neither.
type child struct {
	name, src string
	params    []string // options and arguments, as for "set"
	stdio     stdio
	env       []string // name=value, nil: the exported variables
}

func (c child) run(ctx context.Context, hc interp.HandlerContext, exec interp.ExecHandlerFunc) error {
	f, err := syntax.NewParser().Parse(strings.NewReader(c.src), c.name)
	if err != nil {
		fmt.Fprintln(c.stdio.err, err)
		return interp.ExitStatus(2)
	}
	env := c.env
	if env == nil {
		env = exported(hc.Env)
	}
	r, err := interp.New(
		interp.StdIO(c.stdio.in, c.stdio.out, c.stdio.err),
		interp.Dir(hc.Dir),
		interp.Env(expand.ListEnviron(env...)),
		interp.CallHandler(renameCall),
		interp.OpenHandler(openHandler),
		interp.ProcSubstHandler(procSubst),
		interp.ExecHandlers(func(interp.ExecHandlerFunc) interp.ExecHandlerFunc { return exec }),
		interp.Params(c.params...),
	)
	if err != nil {
		fmt.Fprintf(c.stdio.err, "%s: %v\n", c.name, err)
		return interp.ExitStatus(2)
	}
	return r.Run(ctx, f)
}

// childStatus turns the result of child.run into an exit status.
func childStatus(err error) (int, error) {
	if st, ok := errors.AsType[interp.ExitStatus](err); ok {
		return int(st), nil
	}
	return 0, err
}

const shUsage = "usage: sh [-eux] [-c command | file] [argument...]"

// shCmd is sh and bash: "sh -c '...'", "sh file" and "curl ... | sh".
func shCmd(ctx context.Context, hc interp.HandlerContext, args []string, exec interp.ExecHandlerFunc) error {
	command, stdin := false, false
	var set []string
	for len(args) > 0 && len(args[0]) > 1 && (args[0][0] == '-' || args[0][0] == '+') {
		a := args[0]
		args = args[1:]
		if a == "--" {
			break
		}
		if strings.HasPrefix(a, "--") { // --login, --norc, ...
			continue
		}
		for _, c := range a[1:] {
			switch c {
			case 'c':
				command = true
			case 's':
				stdin = true
			case 'i', 'l', 'v':
			case 'o':
				if len(args) == 0 {
					return fail(hc, 2, shUsage)
				}
				set, args = append(set, a[:1]+"o", args[0]), args[1:]
			default:
				set = append(set, a[:1]+string(c))
			}
		}
	}
	name, src := "sh", ""
	std := stdio{stdinOf(hc), hc.Stdout, hc.Stderr}
	switch {
	case command:
		if len(args) == 0 {
			return fail(hc, 2, "sh: -c: option requires an argument")
		}
		src, args = args[0], args[1:]
		if len(args) > 0 {
			name, args = args[0], args[1:]
		}
	case stdin || len(args) == 0:
		if fromTerminal(hc.Stdin) {
			return fail(hc, 1, "sh: this terminal has a shell already, it takes a script: sh file, sh -c command or command | sh")
		}
		b, err := io.ReadAll(std.in)
		if err != nil {
			return fail(hc, 1, "sh: %v", err)
		}
		// The commands of the script would read the rest of it.
		src, std.in = string(b), strings.NewReader("")
	default:
		name, args = args[0], args[1:]
		b, err := os.ReadFile(abs(hc, name))
		if err != nil {
			return fail(hc, 127, "sh: %s: %v", name, unwrap(err))
		}
		src = string(b)
	}
	return child{name: name, src: src, params: slices.Concat(set, []string{"--"}, args), stdio: std}.run(ctx, hc, exec)
}

// runFile runs a command with a slash in its name: one of the tools of
// tabernetes by the path that scripts use for it (/usr/bin/env), or a script
// with its "#!" line.
func runFile(ctx context.Context, hc interp.HandlerContext, args []string, exec interp.ExecHandlerFunc) error {
	name := args[0]
	if dir, base := path.Split(name); toolPath(base) != "" && slices.Contains([]string{"/bin/", "/usr/bin/", "/usr/local/bin/"}, dir) {
		return exec(ctx, append([]string{base}, args[1:]...))
	}
	fi, err := os.Stat(abs(hc, name))
	switch {
	case err != nil:
		return fail(hc, 127, "%s: %v", name, unwrap(err))
	case fi.IsDir():
		return fail(hc, 126, "%s: is a directory", name)
	case fi.Mode()&0o111 == 0:
		return fail(hc, 126, "%s: permission denied (chmod +x %s, or sh %s)", name, name, name)
	}
	b, err := os.ReadFile(abs(hc, name))
	if err != nil {
		return fail(hc, 126, "%s: %v", name, unwrap(err))
	}
	if bytes.HasPrefix(b, []byte("\x7fELF")) || bytes.IndexByte(b[:min(len(b), 512)], 0) >= 0 {
		return fail(hc, 126, "%s: this terminal runs scripts, no binaries; programs run in pods", name)
	}
	program := []string{"sh"}
	if line, _, _ := strings.Cut(string(b), "\n"); strings.HasPrefix(line, "#!") {
		if f := strings.Fields(line[2:]); len(f) > 0 {
			if path.Base(f[0]) == "env" && len(f) > 1 {
				f = f[1:]
			}
			f[0] = path.Base(f[0])
			program = f
		}
	}
	return exec(ctx, slices.Concat(program, []string{name}, args[1:]))
}

// toolPath is the path that "which" gives for a command of tabernetes, or "".
// There is no such file: the commands are functions.
func toolPath(name string) string {
	others := []string{"kubectl", "k", "helm", "kustomize", "doom", "llm", "echo", "printf", "true", "false", "test", "pwd"}
	if coreutils[name] == nil && !slices.Contains(others, name) {
		return ""
	}
	return "/usr/bin/" + name
}

func init() {
	interp.TabernetesLookPath = toolPath // "command -v" and "type"
}

func which(_ context.Context, hc interp.HandlerContext, args []string, _ interp.ExecHandlerFunc) error {
	_, args, err := opts("which", args, "as", nil)
	if err != nil {
		return fail(hc, 2, "%v", err)
	}
	code := 0
	for _, a := range args {
		p, err := interp.LookPathDir(hc.Dir, hc.Env, a)
		if err != nil {
			code = 1
			continue
		}
		fmt.Fprintln(hc.Stdout, p)
	}
	return exitCode(code)
}

// sudo runs the command: the shell is root already.
func sudo(ctx context.Context, hc interp.HandlerContext, args []string, exec interp.ExecHandlerFunc) error {
	_, args, err := optsFirst("sudo", args, "EHSiknsu:g:", map[string]string{
		"preserve-env": "E", "set-home": "H", "stdin": "S", "login": "i", "non-interactive": "n", "shell": "s", "user": "u", "group": "g",
	})
	if err != nil {
		return fail(hc, 1, "%v", err)
	}
	if len(args) == 0 { // sudo -i
		return nil
	}
	return env(ctx, hc, args, exec) // sudo NAME=value command
}

// id prints the user of the shell, which is always root.
func id(_ context.Context, hc interp.HandlerContext, args []string, _ interp.ExecHandlerFunc) error {
	o, args, err := opts("id", args, "uGgnr", map[string]string{"user": "u", "groups": "G", "group": "g", "name": "n", "real": "r"})
	switch {
	case err != nil:
		return fail(hc, 1, "%v", err)
	case len(args) > 0 && args[0] != "root":
		return fail(hc, 1, "id: %s: no such user", args[0])
	case !has(o, "u") && !has(o, "g") && !has(o, "G"):
		fmt.Fprintln(hc.Stdout, "uid=0(root) gid=0(root) groups=0(root)")
	case has(o, "n"):
		fmt.Fprintln(hc.Stdout, "root")
	default:
		fmt.Fprintln(hc.Stdout, "0")
	}
	return nil
}

// seconds reads a time of sleep, timeout and watch: 5, 0.5, 5m or 1m30s.
func seconds(s string) (time.Duration, error) {
	if f, err := strconv.ParseFloat(s, 64); err == nil && f >= 0 {
		return time.Duration(f * float64(time.Second)), nil
	}
	if d, ok := strings.CutSuffix(s, "d"); ok {
		if f, err := strconv.ParseFloat(d, 64); err == nil && f >= 0 {
			return time.Duration(f * 24 * float64(time.Hour)), nil
		}
	}
	if d, err := time.ParseDuration(s); err == nil && d >= 0 {
		return d, nil
	}
	return 0, fmt.Errorf("invalid time interval %q", s)
}

func timeout(ctx context.Context, hc interp.HandlerContext, args []string, exec interp.ExecHandlerFunc) error {
	o, args, err := optsFirst("timeout", args, "k:s:vfp", map[string]string{
		"kill-after": "k", "signal": "s", "verbose": "v", "foreground": "f", "preserve-status": "p",
	})
	if err != nil {
		return fail(hc, 125, "%v", err)
	}
	if len(args) < 2 {
		return fail(hc, 125, "usage: timeout seconds command [argument...]")
	}
	d, err := seconds(args[0])
	if err != nil {
		return fail(hc, 125, "timeout: %v", err)
	}
	child, cancel := context.WithCancel(ctx)
	defer cancel()
	if d > 0 { // 0 is no limit
		child, cancel = context.WithTimeout(ctx, d)
		defer cancel()
	}
	err = exec(child, args[1:])
	if ctx.Err() == nil && errors.Is(child.Err(), context.DeadlineExceeded) {
		if has(o, "p") {
			return interp.ExitStatus(143)
		}
		return interp.ExitStatus(124)
	}
	return err
}

// watch runs a command again and again, on the whole terminal.
func watch(ctx context.Context, hc interp.HandlerContext, args []string, exec interp.ExecHandlerFunc) error {
	o, args, err := optsFirst("watch", args, "n:tdegcx", map[string]string{
		"interval": "n", "no-title": "t", "differences": "d", "errexit": "e", "chgexit": "g", "color": "c", "exec": "x",
	})
	if err != nil {
		return fail(hc, 2, "%v", err)
	}
	if len(args) == 0 {
		return fail(hc, 2, "usage: watch [-n seconds] [-d] [-t] [-e] [-g] [-x] command [argument...]")
	}
	w := &watcher{every: 2 * time.Second, cmdline: strings.Join(args, " "), node: "tab", opts: o}
	if v, ok := o["n"]; ok {
		if w.every, err = seconds(v); err != nil {
			return fail(hc, 2, "watch: %v", err)
		}
		w.every = max(w.every, 100*time.Millisecond)
	}
	if s := sessionFrom(ctx); s != nil {
		w.node = s.name
	}
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	results := make(chan watchRun, 1)
	run := func() {
		var out bytes.Buffer
		std := stdio{strings.NewReader(""), &out, &out}
		c := child{name: "sh", src: w.cmdline, stdio: std}
		if has(o, "x") {
			c = child{name: "watch", src: `"$@"`, params: append([]string{"--"}, args...), stdio: std}
		}
		code, err := childStatus(c.run(ctx, hc, exec))
		if err != nil {
			fmt.Fprintln(&out, err)
			code = 1
		}
		results <- watchRun{out.String(), code, time.Now()}
	}

	var keys chan string // stays nil for a pipe
	full := isTerminal(hc.Stdout)
	if full {
		w.tty = termFrom(ctx)
		keys = w.tty.keys
		leave := w.tty.enterRaw()
		defer leave()
		io.WriteString(w.tty, "\x1b[?25l")
		defer io.WriteString(w.tty, "\x1b[?25h")
	}
	var last string
	var next <-chan time.Time
	runs, failed := 0, false
	go run()
	for {
		select {
		case r := <-results:
			if runs++; full {
				w.show(r)
			} else if _, err := io.WriteString(hc.Stdout, r.out); err != nil {
				return interp.ExitStatus(1)
			}
			if has(o, "g") && runs > 1 && r.out != last {
				return nil
			}
			last = r.out
			if has(o, "e") && r.code != 0 {
				if !full {
					return exitCode(r.code)
				}
				failed = true
				io.WriteString(w.tty, "\r\n\x1b[7mcommand exit with a non-zero status, press a key to exit\x1b[0m")
				continue
			}
			next = time.After(w.every)
		case <-next:
			go run()
		case s := <-keys:
			if s == resizeKey {
				w.draw()
				continue
			}
			if failed {
				return exitCode(w.last.code)
			}
			for _, k := range parseKeys(s) {
				switch {
				case k.name == "ctrl-c":
					return interp.ExitStatus(130)
				case k.r == 'q':
					return nil
				}
			}
		case <-ctx.Done():
			return interp.ExitStatus(130)
		}
	}
}

type watchRun struct {
	out  string
	code int
	at   time.Time
}

type watcher struct {
	every         time.Duration
	cmdline, node string
	opts          map[string]string
	tty           *terminal
	last          watchRun
	before        [][]rune // the screen before, for -d
}

func (w *watcher) show(r watchRun) {
	if !w.last.at.IsZero() {
		cols, rows := w.tty.size()
		w.before = watchScreen(w.last.out, cols, rows)
	}
	w.last = r
	w.draw()
}

func (w *watcher) draw() {
	if w.last.at.IsZero() {
		return
	}
	cols, rows := w.tty.size()
	var b strings.Builder
	b.WriteString("\x1b[H")
	if !has(w.opts, "t") {
		left := fmt.Sprintf("Every %.1fs: %s", w.every.Seconds(), w.cmdline)
		b.WriteString("\x1b[K" + watchTitle(left, w.node+": "+w.last.at.Format(time.ANSIC), cols))
		b.WriteString("\r\n\x1b[K\r\n")
		rows -= 2
	}
	screen := watchScreen(w.last.out, cols, rows)
	for y, l := range screen {
		if y > 0 {
			b.WriteString("\r\n")
		}
		b.WriteString("\x1b[K")
		if has(w.opts, "d") && y < len(w.before) {
			b.WriteString(watchDiff(w.before[y], l))
		} else {
			b.WriteString(string(l))
		}
	}
	if len(screen) < rows { // else the line end would scroll
		b.WriteString("\r\n\x1b[J")
	}
	io.WriteString(w.tty, b.String())
}

// watchTitle puts left and right on one line of the terminal.
func watchTitle(left, right string, cols int) string {
	l, r := []rune(left), []rune(right)
	if len(r) > cols {
		return string(l[:min(len(l), cols)])
	}
	if room := cols - len(r) - 1; len(l) > room {
		l = append(l[:max(room-3, 0)], []rune("...")[:min(3, max(room, 0))]...)
	}
	return string(l) + strings.Repeat(" ", max(cols-len(l)-len(r), 0)) + string(r)
}

// watchScreen cuts the output of a command to the size of the terminal.
func watchScreen(out string, cols, rows int) [][]rune {
	var screen [][]rune
	for _, l := range strings.Split(strings.TrimSuffix(stripANSI(out), "\n"), "\n") {
		if len(screen) == rows {
			break
		}
		var line []rune
		for _, c := range strings.TrimSuffix(l, "\r") {
			if c == '\t' {
				line = append(line, []rune("        ")[len(line)%8:]...)
			} else if c >= ' ' {
				line = append(line, c)
			}
		}
		screen = append(screen, line[:min(len(line), cols)])
	}
	return screen
}

// watchDiff marks the characters of now that were not in before.
func watchDiff(before, now []rune) string {
	var b strings.Builder
	marked := false
	for i, c := range now {
		if changed := i >= len(before) || before[i] != c; changed != marked {
			marked = changed
			b.WriteString(map[bool]string{true: "\x1b[7m", false: "\x1b[27m"}[changed])
		}
		b.WriteRune(c)
	}
	if marked {
		b.WriteString("\x1b[27m")
	}
	return b.String()
}
