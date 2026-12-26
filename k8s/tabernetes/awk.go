package main

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"io"
	"io/fs"
	"os"
	"strings"

	goawk "github.com/benhoyt/goawk/interp"
	"github.com/benhoyt/goawk/lexer"
	"github.com/benhoyt/goawk/parser"
	"mvdan.cc/sh/v3/interp"
)

const awkUsage = "usage: awk [-F fs] [-v var=value] [program | -f file] [file...]"

// awk is GoAWK. system() and the pipes of a program run in the shell of the
// terminal.
func awk(ctx context.Context, hc interp.HandlerContext, args []string, exec interp.ExecHandlerFunc) error {
	var source []string
	conf := &goawk.Config{
		Stdin:      stdinOf(hc),
		Error:      hc.Stderr,
		Argv0:      "awk",
		Chars:      true,
		FileSystem: dirFS{hc},
		Exec: func(ctx context.Context, cmdline string, stdin io.Reader, stdout, stderr io.Writer) (int, error) {
			return childStatus(child{name: "sh", src: cmdline, stdio: stdio{stdin, stdout, stderr}}.run(ctx, hc, exec))
		},
	}
	for _, v := range exported(hc.Env) {
		name, value, _ := strings.Cut(v, "=")
		conf.Environ = append(conf.Environ, name, value)
	}
	fromFile := false
	for len(args) > 0 && len(args[0]) > 1 && args[0][0] == '-' {
		a := args[0]
		args = args[1:]
		if a == "--" {
			break
		}
		if len(a) == 2 && strings.Contains("Fvf", a[1:]) {
			if len(args) == 0 {
				return fail(hc, 2, "awk: option %s needs a value", a)
			}
			a, args = a+args[0], args[1:]
		}
		switch v := a[2:]; a[1] {
		case 'F':
			if v == "t" { // POSIX
				v = `\t`
			}
			conf.Vars = append(conf.Vars, "FS", awkUnescape(v))
		case 'v':
			name, value, ok := strings.Cut(v, "=")
			if !ok {
				return fail(hc, 2, "awk: -v needs name=value, not %q", v)
			}
			conf.Vars = append(conf.Vars, name, awkUnescape(value))
		case 'f':
			b, err := os.ReadFile(abs(hc, v))
			if err != nil {
				return fail(hc, 2, "awk: %s: %v", v, unwrap(err))
			}
			source, fromFile = append(source, string(b)), true
		default:
			return fail(hc, 2, "awk: unknown option %s\n%s", a, awkUsage)
		}
	}
	if !fromFile {
		if len(args) == 0 {
			return fail(hc, 2, awkUsage)
		}
		source, args = args[:1], args[1:]
	}
	conf.Args = args

	src := []byte(strings.Join(source, "\n"))
	prog, err := parser.ParseProgram(src, nil)
	if err != nil {
		var pe *parser.ParseError
		if errors.As(err, &pe) {
			line := bytes.Split(src, []byte("\n"))[pe.Position.Line-1]
			return fail(hc, 2, "awk: line %d: %s\n%s\n%*s", pe.Position.Line, pe.Message, line, pe.Position.Column, "^")
		}
		return fail(hc, 2, "awk: %v", err)
	}
	in, err := goawk.New(prog)
	if err != nil {
		return fail(hc, 2, "awk: %v", err)
	}
	// Lines reach the terminal at once ("kubectl get pods -w | awk ..."), and
	// everything else in larger pieces.
	conf.Output = hc.Stdout
	if !isTerminal(hc.Stdout) {
		conf.Output = bufio.NewWriterSize(hc.Stdout, 64<<10)
	}
	status, err := in.ExecuteContext(ctx, conf)
	if ctx.Err() != nil {
		return interp.ExitStatus(130)
	}
	if err != nil {
		return fail(hc, 2, "awk: %v", err)
	}
	return exitCode(status)
}

func awkUnescape(s string) string {
	if u, err := lexer.Unescape(s); err == nil {
		return u
	}
	return s
}

// dirFS is the file system for awk: names are relative to the directory of
// the shell.
type dirFS struct{ hc interp.HandlerContext }

func (d dirFS) Open(name string) (fs.File, error) {
	return os.Open(abs(d.hc, name))
}

func (d dirFS) Create(name string) (io.WriteCloser, error) {
	return d.write(name, os.O_TRUNC)
}

func (d dirFS) Append(name string) (io.WriteCloser, error) {
	return d.write(name, os.O_APPEND)
}

func (d dirFS) write(name string, flag int) (io.WriteCloser, error) {
	if name == "/dev/null" {
		return devNull{}, nil
	}
	return os.OpenFile(abs(d.hc, name), os.O_CREATE|os.O_WRONLY|flag, 0o644)
}
