package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/pmezard/go-difflib/difflib"
	kubectldiff "k8s.io/kubectl/pkg/cmd/diff"
	utilexec "k8s.io/utils/exec"
	"mvdan.cc/sh/v3/interp"
)

// diff compares files or directories, in the format of GNU diff. kubectl diff
// uses it, too: it runs "diff -u -N <dir> <dir>" (k8s/patch.go).

const diffUsage = "usage: diff [-uNrqiwBbs] [-U n] [--color] file1 file2"

func init() {
	kubectldiff.RunDiff = func(args []string, stdout, stderr io.Writer) error {
		dir, err := os.Getwd()
		if err != nil {
			return err
		}
		hc := interp.HandlerContext{Dir: dir, Stdout: stdout, Stderr: stderr}
		if st, ok := errors.AsType[interp.ExitStatus](diffCmd(context.Background(), hc, args, nil)); ok {
			return utilexec.CodeExitError{Err: fmt.Errorf("exit status %d", st), Code: int(st)}
		}
		return nil
	}
}

type differ struct {
	hc      interp.HandlerContext
	o       map[string]string
	context int
	color   bool
	flags   string // of the command line, for header
	header  string // "diff -r a/x b/x", in front of the files of directories
	differ  bool
	trouble bool
}

func diffCmd(_ context.Context, hc interp.HandlerContext, args []string, _ interp.ExecHandlerFunc) error {
	o, files, err := opts("diff", args, "uU:NrqiwbBsa~", map[string]string{
		"unified": "u", "new-file": "N", "recursive": "r", "brief": "q", "ignore-case": "i", "ignore-all-space": "w",
		"ignore-space-change": "b", "ignore-blank-lines": "B", "report-identical-files": "s", "text": "a", "color": "~",
	})
	if err != nil {
		return fail(hc, 2, "%v", err)
	}
	if len(files) != 2 {
		return fail(hc, 2, diffUsage)
	}
	d := &differ{hc: hc, o: o, context: 3}
	d.color = has(o, "~") && (o["~"] == "always" || o["~"] != "never" && isTerminal(hc.Stdout))
	for _, a := range args {
		if a != "-" && strings.HasPrefix(a, "-") && a != "--" {
			d.flags += " " + a
		}
	}
	for _, k := range []string{"u", "U"} { // -U 5 or --unified=5
		if v := o[k]; v != "" {
			if d.context, err = strconv.Atoi(v); err != nil || d.context < 0 {
				return fail(hc, 2, "diff: invalid context length '%s'", v)
			}
			o["u"] = ""
		}
	}
	a, b := files[0], files[1]
	isDir := func(p string) bool {
		fi, err := os.Stat(abs(hc, p))
		return p != "-" && err == nil && fi.IsDir()
	}
	switch da, db := isDir(a), isDir(b); {
	case da && db:
		d.dirs(a, b)
	case da:
		d.files(path.Join(a, path.Base(b)), b)
	case db:
		d.files(a, path.Join(b, path.Base(a)))
	default:
		d.files(a, b)
	}
	switch {
	case d.trouble:
		return interp.ExitStatus(2)
	case d.differ:
		return interp.ExitStatus(1)
	}
	return nil
}

func (d *differ) dirs(a, b string) {
	list := func(dir string) map[string]bool {
		out := map[string]bool{}
		des, err := os.ReadDir(abs(d.hc, dir))
		if err != nil {
			d.fail(dir, err)
		}
		for _, de := range des {
			out[de.Name()] = de.IsDir()
		}
		return out
	}
	left, right := list(a), list(b)
	var names []string
	for n := range left {
		names = append(names, n)
	}
	for n := range right {
		if _, ok := left[n]; !ok {
			names = append(names, n)
		}
	}
	slices.Sort(names)
	for _, n := range names {
		la, inA := left[n]
		lb, inB := right[n]
		pa, pb := a+"/"+n, b+"/"+n
		switch {
		case inA && inB && la && lb:
			if has(d.o, "r") {
				d.dirs(pa, pb)
			} else {
				d.print("Common subdirectories: " + pa + " and " + pb + "\n")
			}
		case inA && inB && la != lb:
			kind := map[bool]string{true: "directory", false: "regular file"}
			d.print(fmt.Sprintf("File %s is a %s while file %s is a %s\n", pa, kind[la], pb, kind[lb]))
			d.differ = true
		case inA && inB, has(d.o, "N") && !la && !lb:
			d.header = "diff" + d.flags + " " + pa + " " + pb + "\n"
			d.files(pa, pb)
			d.header = ""
		case has(d.o, "N") && has(d.o, "r"):
			d.dirs(pa, pb)
		default:
			dir := a
			if inB {
				dir = b
			}
			d.print("Only in " + dir + ": " + n + "\n")
			d.differ = true
		}
	}
}

func (d *differ) print(s string) { io.WriteString(d.hc.Stdout, s) }

func (d *differ) fail(name string, err error) {
	fmt.Fprintf(d.hc.Stderr, "diff: %s: %v\n", name, unwrap(err))
	d.trouble = true
}

func (d *differ) files(a, b string) {
	read := func(name string) ([]byte, time.Time, bool) {
		if name == "-" {
			c, _ := io.ReadAll(stdinOf(d.hc))
			return c, time.Now(), true
		}
		c, err := os.ReadFile(abs(d.hc, name))
		if err != nil {
			if errors.Is(err, fs.ErrNotExist) && has(d.o, "N") {
				return nil, time.Unix(0, 0), true
			}
			d.fail(name, err)
			return nil, time.Time{}, false
		}
		fi, err := os.Stat(filepath.Clean(abs(d.hc, name)))
		if err != nil {
			return c, time.Now(), true
		}
		return c, fi.ModTime(), true
	}
	ca, ta, ok := read(a)
	cb, tb, ok2 := read(b)
	if !ok || !ok2 {
		return
	}
	same := func() {
		if has(d.o, "s") {
			d.print("Files " + a + " and " + b + " are identical\n")
		}
	}
	if bytes.Equal(ca, cb) {
		same()
		return
	}
	binary := bytes.IndexByte(ca, 0) >= 0 || bytes.IndexByte(cb, 0) >= 0
	if binary && !has(d.o, "a") {
		d.print("Binary files " + a + " and " + b + " differ\n")
		d.differ = true
		return
	}
	la, lb := splitLines(ca), splitLines(cb)
	ops := difflib.NewMatcherWithJunk(d.keys(la), d.keys(lb), false, nil)
	groups := ops.GetGroupedOpCodes(d.context)
	if has(d.o, "B") {
		blank := func(l []string) bool {
			return !slices.ContainsFunc(l, func(s string) bool { return strings.TrimSpace(s) != "" })
		}
		groups = slices.DeleteFunc(groups, func(g []difflib.OpCode) bool {
			return !slices.ContainsFunc(g, func(c difflib.OpCode) bool {
				return c.Tag != 'e' && !(blank(la[c.I1:c.I2]) && blank(lb[c.J1:c.J2]))
			})
		})
	}
	if len(groups) == 0 {
		same()
		return
	}
	d.differ = true
	if has(d.o, "q") {
		d.print("Files " + a + " and " + b + " differ\n")
		return
	}
	d.print(d.header)
	if !has(d.o, "u") {
		d.normal(ops.GetOpCodes(), la, lb)
		return
	}
	const stamp = "2006-01-02 15:04:05.000000000 -0700"
	d.line("1", "--- "+a+"\t"+ta.Format(stamp)+"\n")
	d.line("1", "+++ "+b+"\t"+tb.Format(stamp)+"\n")
	span := func(from, to int) string {
		switch to - from {
		case 1:
			return strconv.Itoa(from + 1)
		case 0:
			return strconv.Itoa(from) + ",0"
		}
		return fmt.Sprintf("%d,%d", from+1, to-from)
	}
	for _, g := range groups {
		first, last := g[0], g[len(g)-1]
		d.line("36", fmt.Sprintf("@@ -%s +%s @@\n", span(first.I1, last.I2), span(first.J1, last.J2)))
		for _, c := range g {
			if c.Tag == 'e' {
				for _, l := range la[c.I1:c.I2] {
					d.line("", " "+l)
				}
				continue
			}
			for _, l := range la[c.I1:c.I2] {
				d.line("31", "-"+l)
			}
			for _, l := range lb[c.J1:c.J2] {
				d.line("32", "+"+l)
			}
		}
	}
}

// normal prints the format of diff without -u: 2c2, < old, ---, > new.
func (d *differ) normal(ops []difflib.OpCode, a, b []string) {
	span := func(from, to int) string {
		if to-from <= 1 {
			return strconv.Itoa(to)
		}
		return fmt.Sprintf("%d,%d", from+1, to)
	}
	for _, c := range ops {
		if c.Tag == 'e' {
			continue
		}
		op := map[byte]string{'r': "c", 'd': "d", 'i': "a"}[c.Tag]
		d.line("36", span(c.I1, c.I2)+op+span(c.J1, c.J2)+"\n")
		for _, l := range a[c.I1:c.I2] {
			d.line("31", "< "+l)
		}
		if c.Tag == 'r' {
			d.print("---\n")
		}
		for _, l := range b[c.J1:c.J2] {
			d.line("32", "> "+l)
		}
	}
}

// line prints one line, also the last one of a file without a line end.
func (d *differ) line(color, l string) {
	text, ended := strings.CutSuffix(l, "\n")
	if d.color && color != "" {
		text = "\x1b[" + color + "m" + text + "\x1b[0m"
	}
	d.print(text + "\n")
	if !ended {
		d.print("\\ No newline at end of file\n")
	}
}

// splitLines keeps the line ends.
func splitLines(b []byte) []string {
	l := strings.SplitAfter(string(b), "\n")
	if l[len(l)-1] == "" {
		l = l[:len(l)-1]
	}
	return l
}

// keys is what is compared of the lines.
func (d *differ) keys(l []string) []string {
	if !has(d.o, "i") && !has(d.o, "w") && !has(d.o, "b") {
		return l
	}
	out := make([]string, len(l))
	for i, s := range l {
		if has(d.o, "i") {
			s = strings.ToLower(s)
		}
		if has(d.o, "w") {
			s = strings.Join(strings.Fields(s), "")
		} else if has(d.o, "b") {
			blank := strings.HasPrefix(s, " ") || strings.HasPrefix(s, "\t")
			if s = strings.Join(strings.Fields(s), " "); blank {
				s = " " + s
			}
		}
		out[i] = s
	}
	return out
}
