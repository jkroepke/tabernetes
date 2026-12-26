package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"mvdan.cc/sh/v3/interp"
	"mvdan.cc/sh/v3/syntax"
)

// The tools for files: ls, cp, mv, ln, chmod, find and the small ones for
// paths.

func ls(_ context.Context, hc interp.HandlerContext, args []string, _ interp.ExecHandlerFunc) error {
	o, args, err := opts("ls", args, "la1AdhtrSRFC~", map[string]string{
		"all": "a", "almost-all": "A", "directory": "d", "human-readable": "h", "reverse": "r", "recursive": "R",
		"classify": "F", "color": "~",
	})
	if err != nil {
		return fail(hc, 2, "%v", err)
	}
	if len(args) == 0 {
		args = []string{"."}
	}
	l := &lister{hc: hc, o: o, color: o["~"] == "always" || o["~"] != "never" && isTerminal(hc.Stdout)}
	code := 0
	var files []fs.FileInfo
	var dirs []string
	for _, a := range args {
		fi, err := os.Lstat(abs(hc, a))
		if err == nil && fi.Mode()&fs.ModeSymlink != 0 && !has(o, "l") {
			if t, serr := os.Stat(abs(hc, a)); serr == nil && t.IsDir() {
				fi = t
			}
		}
		switch {
		case err != nil:
			fmt.Fprintf(hc.Stderr, "ls: cannot access '%s': %v\n", a, unwrap(err))
			code = 2
		case fi.IsDir() && !has(o, "d"):
			dirs = append(dirs, a)
		default:
			files = append(files, named{fi, a})
		}
	}
	if len(files) > 0 {
		l.list("", files)
	}
	for i, d := range dirs {
		if err := l.dir(d, len(args) > 1 || has(o, "R"), i > 0 || len(files) > 0); err != nil {
			fmt.Fprintf(hc.Stderr, "ls: cannot access '%s': %v\n", d, unwrap(err))
			code = 2
		}
	}
	return exitCode(code)
}

// named is a file with the name of the command line.
type named struct {
	fs.FileInfo
	name string
}

func (n named) Name() string { return n.name }

type lister struct {
	hc    interp.HandlerContext
	o     map[string]string
	color bool
}

func (l *lister) dir(name string, title, gap bool) error {
	des, err := os.ReadDir(abs(l.hc, name))
	if err != nil {
		return err
	}
	var entries []fs.FileInfo
	if has(l.o, "a") {
		for _, n := range []string{".", ".."} {
			if fi, err := os.Stat(filepath.Join(abs(l.hc, name), n)); err == nil {
				entries = append(entries, named{fi, n})
			}
		}
	}
	for _, de := range des {
		if strings.HasPrefix(de.Name(), ".") && !has(l.o, "a") && !has(l.o, "A") {
			continue
		}
		if fi, err := de.Info(); err == nil {
			entries = append(entries, fi)
		}
	}
	if gap {
		fmt.Fprintln(l.hc.Stdout)
	}
	if title {
		fmt.Fprintf(l.hc.Stdout, "%s:\n", name)
	}
	l.list(name, entries)
	if !has(l.o, "R") {
		return nil
	}
	for _, e := range entries {
		if e.IsDir() && e.Name() != "." && e.Name() != ".." {
			if err := l.dir(strings.TrimSuffix(name, "/")+"/"+e.Name(), true, true); err != nil {
				return err
			}
		}
	}
	return nil
}

func (l *lister) list(dir string, entries []fs.FileInfo) {
	switch {
	case has(l.o, "t"):
		slices.SortStableFunc(entries, func(a, b fs.FileInfo) int { return b.ModTime().Compare(a.ModTime()) })
	case has(l.o, "S"):
		slices.SortStableFunc(entries, func(a, b fs.FileInfo) int { return int(b.Size() - a.Size()) })
	}
	if has(l.o, "r") {
		slices.Reverse(entries)
	}
	if has(l.o, "l") {
		sizes, width := make([]string, len(entries)), 0
		for i, e := range entries {
			sizes[i] = strconv.FormatInt(e.Size(), 10)
			if has(l.o, "h") {
				sizes[i] = humanSize(e.Size())
			}
			width = max(width, len(sizes[i]))
		}
		for i, e := range entries {
			name, _ := l.name(e)
			if e.Mode()&fs.ModeSymlink != 0 {
				if t, err := os.Readlink(filepath.Join(abs(l.hc, dir), e.Name())); err == nil {
					name += " -> " + t
				}
			}
			at := e.ModTime().Format("Jan _2 15:04")
			if age := time.Since(e.ModTime()); age > 180*24*time.Hour || age < -time.Hour {
				at = e.ModTime().Format("Jan _2  2006")
			}
			fmt.Fprintf(l.hc.Stdout, "%s 1 root root %*s %s %s\n", modeString(e.Mode()), width, sizes[i], at, name)
		}
		return
	}
	names, widths := make([]string, len(entries)), make([]int, len(entries))
	for i, e := range entries {
		names[i], widths[i] = l.name(e)
	}
	if !l.color || has(l.o, "1") || len(names) == 0 {
		for _, n := range names {
			fmt.Fprintln(l.hc.Stdout, n)
		}
		return
	}
	// as many columns as the terminal has room for, filled from top to bottom
	total := termCols(l.hc)
	for rows := 1; ; rows++ {
		var cols []int
		sum := 0
		for i := 0; i < len(names); i += rows {
			w := slices.Max(widths[i:min(i+rows, len(names))]) + 2
			cols, sum = append(cols, w), sum+w
		}
		if sum-2 > total && rows < len(names) {
			continue
		}
		for y := range rows {
			var b strings.Builder
			for x, i := 0, y; i < len(names); x, i = x+1, i+rows {
				b.WriteString(names[i])
				if i+rows < len(names) {
					b.WriteString(strings.Repeat(" ", cols[x]-widths[i]))
				}
			}
			fmt.Fprintln(l.hc.Stdout, b.String())
		}
		return
	}
}

// termCols is the width of the terminal that hc writes to.
func termCols(hc interp.HandlerContext) int {
	w := hc.Stdout
	for {
		switch t := w.(type) {
		case ctxWriter:
			w = t.w
		case holdWriter:
			cols, _ := t.t.size()
			return cols
		default:
			return 80
		}
	}
}

// name is the name of e to show, and its width.
func (l *lister) name(e fs.FileInfo) (string, int) {
	name := e.Name()
	width := len([]rune(name))
	color, mark := "", ""
	switch {
	case e.IsDir():
		color, mark = "1;34", "/"
	case e.Mode()&fs.ModeSymlink != 0:
		color, mark = "1;36", "@"
	case e.Mode()&0o111 != 0:
		color, mark = "1;32", "*"
	}
	if l.color && color != "" {
		name = "\x1b[" + color + "m" + name + "\x1b[0m"
	}
	if has(l.o, "F") {
		name, width = name+mark, width+len(mark)
	}
	return name, width
}

// modeString is the mode as ls prints it; Go shows a link as L.
func modeString(m fs.FileMode) string {
	t := "-"
	switch {
	case m.IsDir():
		t = "d"
	case m&fs.ModeSymlink != 0:
		t = "l"
	case m&fs.ModeCharDevice != 0:
		t = "c"
	}
	return t + m.Perm().String()[1:]
}

func humanSize(n int64) string {
	if n < 1024 {
		return strconv.FormatInt(n, 10)
	}
	f, units := float64(n), "KMGT"
	for f /= 1024; f >= 1024 && len(units) > 1; f /= 1024 {
		units = units[1:]
	}
	if f < 10 {
		return fmt.Sprintf("%.1f%c", f, units[0])
	}
	return fmt.Sprintf("%.0f%c", f, units[0])
}

// targets splits the operands of cp, mv and ln into the sources and the name
// for each at the destination.
func targets(hc interp.HandlerContext, name string, o map[string]string, args []string) (from, to []string, err error) {
	dest, ok := o["t"]
	if !ok {
		if len(args) < 2 {
			return nil, nil, fail(hc, 1, "usage: %s source... destination", name)
		}
		dest, args = args[len(args)-1], args[:len(args)-1]
	}
	fi, serr := os.Stat(abs(hc, dest))
	isDir := serr == nil && fi.IsDir() && !has(o, "T")
	if !isDir && (len(args) > 1 || ok || strings.HasSuffix(dest, "/") && name != "mv" && !has(o, "r")) {
		return nil, nil, fail(hc, 1, "%s: target '%s': No such directory", name, dest)
	}
	for _, a := range args {
		t := dest
		if isDir {
			t = path.Join(dest, path.Base(filepath.Clean(a)))
		}
		to = append(to, t)
	}
	return args, to, nil
}

func cp(_ context.Context, hc interp.HandlerContext, args []string, _ interp.ExecHandlerFunc) error {
	o, args, err := opts("cp", args, "rRapfnvt:TLPd", map[string]string{
		"recursive": "r", "archive": "a", "preserve": "p", "force": "f", "no-clobber": "n", "verbose": "v",
		"target-directory": "t", "no-target-directory": "T",
	})
	if err != nil {
		return fail(hc, 2, "%v", err)
	}
	if has(o, "R") || has(o, "a") {
		o["r"] = ""
	}
	from, to, err := targets(hc, "cp", o, args)
	if err != nil {
		return err
	}
	code := 0
	var copyTo func(from, to string) error
	copyTo = func(from, to string) error {
		src, dst := abs(hc, from), abs(hc, to)
		fi, err := os.Stat(src)
		if err != nil {
			return fmt.Errorf("cannot stat '%s': %w", from, unwrap(err))
		}
		if t, err := os.Stat(dst); err == nil {
			if os.SameFile(fi, t) {
				return fmt.Errorf("'%s' and '%s' are the same file", from, to)
			}
			if has(o, "n") && !fi.IsDir() {
				return nil
			}
		}
		if fi.IsDir() {
			if !has(o, "r") {
				return fmt.Errorf("-r not specified; omitting directory '%s'", from)
			}
			if strings.HasPrefix(dst+"/", src+"/") {
				return fmt.Errorf("cannot copy a directory, '%s', into itself, '%s'", from, to)
			}
			if err := os.MkdirAll(dst, fi.Mode().Perm()); err != nil {
				return fmt.Errorf("cannot create directory '%s': %w", to, unwrap(err))
			}
			des, err := os.ReadDir(src)
			if err != nil {
				return fmt.Errorf("cannot access '%s': %w", from, unwrap(err))
			}
			for _, de := range des {
				if err := copyTo(path.Join(from, de.Name()), path.Join(to, de.Name())); err != nil {
					return err
				}
			}
			return nil
		}
		if fi.Mode()&fs.ModeCharDevice != 0 && has(o, "r") {
			return fmt.Errorf("cannot create special file '%s': Operation not permitted", to)
		}
		r, err := os.Open(src)
		if err != nil {
			return fmt.Errorf("cannot open '%s' for reading: %w", from, unwrap(err))
		}
		defer r.Close()
		w, err := os.OpenFile(dst, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, fi.Mode().Perm())
		if err != nil {
			return fmt.Errorf("cannot create regular file '%s': %w", to, unwrap(err))
		}
		defer w.Close()
		if _, err := io.Copy(w, r); err != nil {
			return fmt.Errorf("error copying '%s' to '%s': %w", from, to, unwrap(err))
		}
		if has(o, "p") || has(o, "a") {
			os.Chtimes(dst, fi.ModTime(), fi.ModTime())
		}
		if has(o, "v") {
			fmt.Fprintf(hc.Stdout, "'%s' -> '%s'\n", from, to)
		}
		return nil
	}
	for i, f := range from {
		if err := copyTo(f, to[i]); err != nil {
			fmt.Fprintf(hc.Stderr, "cp: %v\n", err)
			code = 1
		}
	}
	return exitCode(code)
}

func mv(_ context.Context, hc interp.HandlerContext, args []string, _ interp.ExecHandlerFunc) error {
	o, args, err := opts("mv", args, "fnvt:T", map[string]string{
		"force": "f", "no-clobber": "n", "verbose": "v", "target-directory": "t", "no-target-directory": "T",
	})
	if err != nil {
		return fail(hc, 2, "%v", err)
	}
	from, to, err := targets(hc, "mv", o, args)
	if err != nil {
		return err
	}
	code := 0
	for i, f := range from {
		if _, err := os.Lstat(abs(hc, to[i])); err == nil && has(o, "n") {
			continue
		}
		a, aerr := os.Lstat(abs(hc, f))
		b, berr := os.Lstat(abs(hc, to[i]))
		if aerr == nil && berr == nil && os.SameFile(a, b) {
			fmt.Fprintf(hc.Stderr, "mv: '%s' and '%s' are the same file\n", f, to[i])
			code = 1
		} else if err := os.Rename(abs(hc, f), abs(hc, to[i])); err != nil {
			fmt.Fprintf(hc.Stderr, "mv: cannot move '%s' to '%s': %v\n", f, to[i], unwrap(err))
			code = 1
		} else if has(o, "v") {
			fmt.Fprintf(hc.Stdout, "renamed '%s' -> '%s'\n", f, to[i])
		}
	}
	return exitCode(code)
}

func ln(_ context.Context, hc interp.HandlerContext, args []string, _ interp.ExecHandlerFunc) error {
	o, args, err := opts("ln", args, "sfnvt:T", map[string]string{"symbolic": "s", "force": "f", "no-dereference": "n", "verbose": "v"})
	if err != nil {
		return fail(hc, 2, "%v", err)
	}
	if len(args) == 1 {
		args = append(args, ".")
	}
	if has(o, "n") {
		o["T"] = ""
	}
	from, to, err := targets(hc, "ln", o, args)
	if err != nil {
		return err
	}
	for i, f := range from {
		if has(o, "f") {
			os.Remove(abs(hc, to[i]))
		}
		if has(o, "s") {
			err = os.Symlink(f, abs(hc, to[i]))
		} else {
			err = os.Link(abs(hc, f), abs(hc, to[i]))
		}
		if err != nil {
			return fail(hc, 1, "ln: failed to create %slink '%s': %v", map[bool]string{true: "symbolic "}[has(o, "s")], to[i], unwrap(err))
		}
	}
	return nil
}

var chmodClause = regexp.MustCompile(`^([ugoa]*)([-+=])([rwxXst]*)$`)

// newMode applies a mode of chmod, 755 or u+x,go-w, to an old one.
func newMode(spec string, old fs.FileMode) (fs.FileMode, error) {
	if n, err := strconv.ParseUint(spec, 8, 12); err == nil {
		return fs.FileMode(n) & 0o777, nil
	}
	m := old.Perm()
	for _, c := range strings.Split(spec, ",") {
		p := chmodClause.FindStringSubmatch(c)
		if p == nil {
			return 0, fmt.Errorf("invalid mode: '%s'", spec)
		}
		var bits, who fs.FileMode
		for _, f := range p[3] {
			switch {
			case f == 'r':
				bits |= 0o444
			case f == 'w':
				bits |= 0o222
			case f == 'x', f == 'X' && (old.IsDir() || old&0o111 != 0):
				bits |= 0o111
			}
		}
		for _, w := range p[1] {
			who |= map[rune]fs.FileMode{'u': 0o700, 'g': 0o070, 'o': 0o007, 'a': 0o777}[w]
		}
		if p[1] == "" {
			if who = 0o777; bits&0o222 != 0 {
				who = 0o755 // the umask
			}
		}
		switch p[2] {
		case "+":
			m |= bits & who
		case "-":
			m &^= bits & who
		case "=":
			m = m&^who | bits&who
		}
	}
	return m, nil
}

func chmod(_ context.Context, hc interp.HandlerContext, args []string, _ interp.ExecHandlerFunc) error {
	// "-x" is a mode, not an option
	recursive := false
	var rest []string
	for _, a := range args {
		switch a {
		case "-R", "--recursive":
			recursive = true
		case "-v", "-f", "-c", "--":
		default:
			rest = append(rest, a)
		}
	}
	if len(rest) < 2 {
		return fail(hc, 1, "usage: chmod [-R] mode file...")
	}
	code := 0
	set := func(name string, fi fs.FileInfo) error {
		m, err := newMode(rest[0], fi.Mode())
		if err != nil {
			return err
		}
		return os.Chmod(name, m)
	}
	for _, a := range rest[1:] {
		fi, err := os.Stat(abs(hc, a))
		if err == nil && recursive && fi.IsDir() {
			err = filepath.Walk(abs(hc, a), func(p string, fi fs.FileInfo, err error) error {
				if err != nil || fi.Mode()&fs.ModeSymlink != 0 {
					return err
				}
				return set(p, fi)
			})
		} else if err == nil {
			err = set(abs(hc, a), fi)
		}
		if err != nil {
			fmt.Fprintf(hc.Stderr, "chmod: %s: %v\n", a, unwrap(err))
			code = 1
		}
	}
	return exitCode(code)
}

func rmdir(_ context.Context, hc interp.HandlerContext, args []string, _ interp.ExecHandlerFunc) error {
	code := 0
	for _, a := range args {
		fi, err := os.Lstat(abs(hc, a))
		if err == nil {
			if err = errors.New("Not a directory"); fi.IsDir() {
				err = os.Remove(abs(hc, a))
			}
		}
		if err != nil {
			fmt.Fprintf(hc.Stderr, "rmdir: failed to remove '%s': %v\n", a, unwrap(err))
			code = 1
		}
	}
	return exitCode(code)
}

func basename(_ context.Context, hc interp.HandlerContext, args []string, _ interp.ExecHandlerFunc) error {
	o, args, err := opts("basename", args, "as:", map[string]string{"multiple": "a", "suffix": "s"})
	if err != nil {
		return fail(hc, 1, "%v", err)
	}
	suffix := o["s"]
	if !has(o, "a") && !has(o, "s") && len(args) == 2 {
		args, suffix = args[:1], args[1]
	}
	if len(args) == 0 || len(args) > 1 && !has(o, "a") && !has(o, "s") {
		return fail(hc, 1, "usage: basename path [suffix]")
	}
	for _, a := range args {
		if b := path.Base(a); b != suffix {
			a = strings.TrimSuffix(b, suffix)
		} else {
			a = b
		}
		fmt.Fprintln(hc.Stdout, a)
	}
	return nil
}

func dirname(_ context.Context, hc interp.HandlerContext, args []string, _ interp.ExecHandlerFunc) error {
	if len(args) == 0 {
		return fail(hc, 1, "usage: dirname path...")
	}
	for _, a := range args {
		if t := strings.TrimRight(a, "/"); t != "" {
			a = t
		}
		fmt.Fprintln(hc.Stdout, path.Dir(a))
	}
	return nil
}

func readlink(ctx context.Context, hc interp.HandlerContext, args []string, exec interp.ExecHandlerFunc) error {
	o, args, err := opts("readlink", args, "femn", nil)
	if err != nil {
		return fail(hc, 1, "%v", err)
	}
	if has(o, "f") || has(o, "e") || has(o, "m") {
		return realpath(ctx, hc, args, exec)
	}
	code := 0
	for _, a := range args {
		t, err := os.Readlink(abs(hc, a))
		if err != nil {
			code = 1
			continue
		}
		fmt.Fprintln(hc.Stdout, t)
	}
	return exitCode(code)
}

func realpath(_ context.Context, hc interp.HandlerContext, args []string, _ interp.ExecHandlerFunc) error {
	_, args, err := opts("realpath", args, "ems", nil)
	if err != nil {
		return fail(hc, 1, "%v", err)
	}
	code := 0
	for _, a := range args {
		// the last part need not exist
		dir, base := filepath.Split(filepath.Clean(abs(hc, a)))
		p, err := filepath.EvalSymlinks(filepath.Join(dir, base))
		if errors.Is(err, fs.ErrNotExist) {
			if p, err = filepath.EvalSymlinks(filepath.Clean(dir)); err == nil {
				p = filepath.Join(p, base)
			}
		}
		if err != nil {
			fmt.Fprintf(hc.Stderr, "realpath: %s: %v\n", a, unwrap(err))
			code = 1
			continue
		}
		fmt.Fprintln(hc.Stdout, p)
	}
	return exitCode(code)
}

func mktemp(_ context.Context, hc interp.HandlerContext, args []string, _ interp.ExecHandlerFunc) error {
	o, args, err := opts("mktemp", args, "dtqup:", map[string]string{"directory": "d", "tmpdir": "p"})
	if err != nil {
		return fail(hc, 1, "%v", err)
	}
	dir, name := os.TempDir(), "tmp.XXXXXXXXXX"
	if len(args) > 0 {
		if name = args[0]; !has(o, "t") {
			dir, name = path.Split(name)
			if dir == "" {
				dir = "."
			}
		}
	}
	if v := o["p"]; v != "" {
		dir = v
	}
	start := strings.TrimRight(name, "X")
	if len(name)-len(start) < 3 {
		return fail(hc, 1, "mktemp: too few X's in template '%s'", name)
	}
	os.MkdirAll(abs(hc, dir), 0o755)
	p := ""
	if has(o, "d") {
		p, err = os.MkdirTemp(abs(hc, dir), start)
	} else {
		var f *os.File
		if f, err = os.CreateTemp(abs(hc, dir), start); err == nil {
			p = f.Name()
			f.Close()
		}
	}
	if err != nil {
		return fail(hc, 1, "mktemp: %v", unwrap(err))
	}
	fmt.Fprintln(hc.Stdout, p)
	return nil
}

// find walks through directories. The expression is parsed into one func,
// like the operators of find: "!" before "-a" before "-o".
type finder struct {
	hc             interp.HandlerContext
	run            func(cmd []string) error
	args           []string
	minDepth       int
	maxDepth       int
	action, deep   bool
	prune, stopped bool
	batches        []*findBatch
}

type findFile struct {
	path  string // as shown
	real  string
	fi    fs.FileInfo
	depth int
}

type findBatch struct{ cmd, files []string } // -exec ... {} +

type findTest func(f *findFile) bool

func find(ctx context.Context, hc interp.HandlerContext, args []string, exec interp.ExecHandlerFunc) error {
	var roots []string
	for len(args) > 0 && !strings.HasPrefix(args[0], "-") && args[0] != "(" && args[0] != "!" {
		roots, args = append(roots, args[0]), args[1:]
	}
	if len(roots) == 0 {
		roots = []string{"."}
	}
	code := 0
	f := &finder{hc: hc, args: args, maxDepth: 1 << 30, run: func(cmd []string) error { return exec(ctx, cmd) }}
	test, err := f.or()
	if err == nil && len(f.args) > 0 {
		err = fmt.Errorf("unexpected '%s'", f.args[0])
	}
	if err != nil {
		return fail(hc, 1, "find: %v", err)
	}
	print := func(p string) {
		if put(hc.Stdout, p) != nil {
			f.stopped = true
		}
	}
	var walk func(p string, depth int)
	walk = func(p string, depth int) {
		file := &findFile{path: p, real: abs(hc, p), depth: depth}
		fi, err := os.Lstat(file.real)
		if err != nil {
			fmt.Fprintf(hc.Stderr, "find: '%s': %v\n", p, unwrap(err))
			code = 1
			return
		}
		file.fi = fi
		visit := func() {
			if depth >= f.minDepth && test(file) && !f.action {
				print(p)
			}
		}
		if f.prune = false; !f.deep {
			visit()
		}
		if fi.IsDir() && !f.prune && depth < f.maxDepth {
			des, _ := os.ReadDir(file.real)
			for _, de := range des {
				if f.stopped || ctx.Err() != nil {
					return
				}
				walk(strings.TrimSuffix(p, "/")+"/"+de.Name(), depth+1)
			}
		}
		if f.deep {
			visit()
		}
	}
	for _, r := range roots {
		walk(r, 0)
	}
	for _, b := range f.batches {
		if len(b.files) > 0 && f.run(slices.Concat(b.cmd, b.files)) != nil {
			code = 1
		}
	}
	return exitCode(code)
}

func (f *finder) or() (findTest, error) {
	a, err := f.and()
	for err == nil && len(f.args) > 0 && (f.args[0] == "-o" || f.args[0] == "-or") {
		f.args = f.args[1:]
		var b findTest
		if b, err = f.and(); err == nil {
			left := a
			a = func(p *findFile) bool { return left(p) || b(p) }
		}
	}
	return a, err
}

func (f *finder) and() (findTest, error) {
	all := func(*findFile) bool { return true }
	for len(f.args) > 0 {
		switch f.args[0] {
		case "-o", "-or", ")":
			return all, nil
		case "-a", "-and":
			f.args = f.args[1:]
		}
		t, err := f.primary()
		if err != nil {
			return nil, err
		}
		left := all
		all = func(p *findFile) bool { return left(p) && t(p) }
	}
	return all, nil
}

func (f *finder) primary() (findTest, error) {
	if len(f.args) == 0 {
		return nil, errors.New("expected an expression")
	}
	name := f.args[0]
	f.args = f.args[1:]
	switch name {
	case "!", "-not":
		t, err := f.primary()
		return func(p *findFile) bool { return !t(p) }, err
	case "(":
		t, err := f.or()
		if err == nil && (len(f.args) == 0 || f.args[0] != ")") {
			err = errors.New("missing ')'")
		}
		if err != nil {
			return nil, err
		}
		f.args = f.args[1:]
		return t, nil
	case "-print", "-print0":
		f.action = true
		end := "\n"
		if name == "-print0" {
			end = "\x00"
		}
		return func(p *findFile) bool {
			if _, err := io.WriteString(f.hc.Stdout, p.path+end); err != nil {
				f.stopped = true
			}
			return true
		}, nil
	case "-prune":
		return func(*findFile) bool { f.prune = true; return true }, nil
	case "-depth":
		f.deep = true
		return func(*findFile) bool { return true }, nil
	case "-delete":
		f.action, f.deep = true, true
		return func(p *findFile) bool {
			if p.path == "." {
				return true
			}
			if err := os.Remove(p.real); err != nil {
				fmt.Fprintf(f.hc.Stderr, "find: cannot delete '%s': %v\n", p.path, unwrap(err))
				return false
			}
			return true
		}, nil
	case "-empty":
		return func(p *findFile) bool {
			if p.fi.IsDir() {
				des, err := os.ReadDir(p.real)
				return err == nil && len(des) == 0
			}
			return p.fi.Mode().IsRegular() && p.fi.Size() == 0
		}, nil
	case "-true":
		return func(*findFile) bool { return true }, nil
	case "-false":
		return func(*findFile) bool { return false }, nil
	case "-exec", "-execdir", "-ok":
		f.action = true
		end := slices.IndexFunc(f.args, func(a string) bool { return a == ";" })
		if plus := slices.Index(f.args, "+"); plus > 0 && f.args[plus-1] == "{}" && (end < 0 || plus < end) {
			b := &findBatch{cmd: slices.Clone(f.args[:plus-1])}
			f.args = f.args[plus+1:]
			f.batches = append(f.batches, b)
			return func(p *findFile) bool { b.files = append(b.files, p.path); return true }, nil
		}
		if end < 1 {
			return nil, fmt.Errorf("missing argument to '%s'", name)
		}
		cmd := slices.Clone(f.args[:end])
		f.args = f.args[end+1:]
		return func(p *findFile) bool {
			c := make([]string, len(cmd))
			for i, a := range cmd {
				c[i] = strings.ReplaceAll(a, "{}", p.path)
			}
			return f.run(c) == nil
		}, nil
	}

	if !slices.Contains([]string{"-name", "-iname", "-path", "-ipath", "-wholename", "-regex", "-type", "-maxdepth", "-mindepth", "-size", "-mtime", "-mmin", "-newer", "-printf"}, name) {
		if strings.HasPrefix(name, "-") {
			return nil, fmt.Errorf("unknown predicate '%s'", name)
		}
		return nil, fmt.Errorf("paths must precede expression: '%s'", name)
	}
	if len(f.args) == 0 {
		return nil, fmt.Errorf("missing argument to '%s'", name)
	}
	v := f.args[0]
	f.args = f.args[1:]
	switch name {
	case "-name", "-iname":
		re, err := globRegexp(v, name == "-iname")
		return func(p *findFile) bool { return re.MatchString(path.Base(p.path)) }, err
	case "-path", "-ipath", "-wholename":
		re, err := globRegexp(v, name == "-ipath")
		return func(p *findFile) bool { return re.MatchString(p.path) }, err
	case "-regex":
		re, err := posixRegexp(v, false, "")
		return func(p *findFile) bool { return re.FindString(p.path) == p.path }, err
	case "-type":
		return func(p *findFile) bool {
			return strings.Contains(v, strings.Replace(modeString(p.fi.Mode())[:1], "-", "f", 1))
		}, nil
	case "-printf":
		f.action = true
		return func(p *findFile) bool {
			if _, err := io.WriteString(f.hc.Stdout, findFormat(v, p)); err != nil {
				f.stopped = true
			}
			return true
		}, nil
	case "-newer":
		fi, err := os.Stat(abs(f.hc, v))
		if err != nil {
			return nil, fmt.Errorf("'%s': %w", v, unwrap(err))
		}
		return func(p *findFile) bool { return p.fi.ModTime().After(fi.ModTime()) }, nil
	}

	// the ones with a number: +n is more, -n less than n
	unit := int64(512)
	digits := strings.TrimLeft(v, "+-")
	if name == "-size" && digits != "" {
		if u, ok := map[byte]int64{'c': 1, 'w': 2, 'b': 512, 'k': 1 << 10, 'M': 1 << 20, 'G': 1 << 30}[digits[len(digits)-1]]; ok {
			unit, digits = u, digits[:len(digits)-1]
		}
	}
	n, err := strconv.ParseInt(digits, 10, 64)
	if err != nil {
		return nil, fmt.Errorf("invalid argument '%s' to '%s'", v, name)
	}
	compare := func(x int64) bool {
		switch v[0] {
		case '+':
			return x > n
		case '-':
			return x < n
		}
		return x == n
	}
	now := time.Now()
	switch name {
	case "-maxdepth":
		f.maxDepth = int(n)
	case "-mindepth":
		f.minDepth = int(n)
	case "-size":
		return func(p *findFile) bool { return compare((p.fi.Size() + unit - 1) / unit) }, nil
	case "-mtime":
		return func(p *findFile) bool { return compare(int64(now.Sub(p.fi.ModTime()) / (24 * time.Hour))) }, nil
	case "-mmin":
		return func(p *findFile) bool { return compare(int64(now.Sub(p.fi.ModTime()) / time.Minute)) }, nil
	}
	return func(*findFile) bool { return true }, nil
}

// xargs runs a command with the words of stdin as extra arguments, through
// the shell, so "kubectl get pods -o name | xargs kubectl delete" works.
func xargs(ctx context.Context, hc interp.HandlerContext, args []string, exec interp.ExecHandlerFunc) error {
	o, args, err := optsFirst("xargs", args, "n:I:L:P:d:0rt", map[string]string{
		"null": "0", "no-run-if-empty": "r", "verbose": "t", "max-args": "n", "max-lines": "L", "replace": "I",
		"max-procs": "P", "delimiter": "d",
	})
	if err != nil {
		return fail(hc, 2, "%v", err)
	}
	if len(args) == 0 {
		args = []string{"echo"}
	}
	b, _ := io.ReadAll(stdinOf(hc))
	code := 0
	run := func(cmd []string) error {
		if has(o, "t") {
			var quoted []string
			for _, a := range cmd {
				q, err := syntax.Quote(a, syntax.LangBash)
				if err != nil {
					q = a
				}
				quoted = append(quoted, q)
			}
			fmt.Fprintln(hc.Stderr, strings.Join(quoted, " "))
		}
		err := exec(ctx, cmd)
		if ctx.Err() != nil {
			return interp.ExitStatus(130)
		}
		switch st, ok := errors.AsType[interp.ExitStatus](err); {
		case !ok:
			return err
		case st == 126 || st == 127:
			return err
		case st == 255:
			return interp.ExitStatus(124)
		case st != 0:
			code = 123
		}
		return nil
	}

	var words []string
	repl, replace := o["I"]
	switch d, ok := o["d"]; {
	case has(o, "0"), ok:
		if has(o, "0") {
			d = "\x00"
		} else if set, _, err := trSet(d); err == nil && len(set) == 1 {
			d = string(set)
		}
		if s := strings.TrimSuffix(string(b), d); s != "" {
			words = strings.Split(s, d)
		}
	case replace, has(o, "L"):
		for _, l := range strings.Split(string(b), "\n") {
			if l = strings.TrimSpace(l); l != "" {
				words = append(words, l)
			}
		}
	default:
		if words, err = xargsWords(string(b)); err != nil {
			return fail(hc, 1, "xargs: %v", err)
		}
	}
	if replace {
		for _, w := range words {
			cmd := make([]string, len(args))
			for i, a := range args {
				cmd[i] = strings.ReplaceAll(a, repl, w)
			}
			if err := run(cmd); err != nil {
				return err
			}
		}
		return exitCode(code)
	}
	n := len(words)
	for _, k := range []string{"n", "L"} {
		if v, ok := o[k]; ok {
			if n, err = strconv.Atoi(v); err != nil || n < 1 {
				return fail(hc, 1, "xargs: invalid number '%s' for -%s", v, k)
			}
		}
	}
	if len(words) == 0 {
		if has(o, "r") {
			return nil
		}
		words, n = nil, 1
		if err := run(args); err != nil {
			return err
		}
	}
	for i := 0; i < len(words); i += n {
		chunk := words[i:min(i+n, len(words))]
		if has(o, "L") { // the words of each line
			var all []string
			for _, l := range chunk {
				w, err := xargsWords(l)
				if err != nil {
					return fail(hc, 1, "xargs: %v", err)
				}
				all = append(all, w...)
			}
			chunk = all
		}
		if err := run(slices.Concat(args, chunk)); err != nil {
			return err
		}
	}
	return exitCode(code)
}

// xargsWords splits the input of xargs at blanks, with its quotes and
// backslashes.
func xargsWords(s string) ([]string, error) {
	var words []string
	var w strings.Builder
	in := false
	quote := byte(0)
	for i := 0; i < len(s); i++ {
		c := s[i]
		switch {
		case quote != 0 && c == quote:
			quote = 0
		case quote != 0 && c == '\n':
			return nil, fmt.Errorf("unmatched %c quote", quote)
		case quote != 0:
			w.WriteByte(c)
		case c == '"' || c == '\'':
			quote, in = c, true
		case c == '\\' && i+1 < len(s):
			i++
			w.WriteByte(s[i])
			in = true
		case c == ' ' || c == '\t' || c == '\n':
			if in {
				words = append(words, w.String())
				w.Reset()
				in = false
			}
		default:
			w.WriteByte(c)
			in = true
		}
	}
	if quote != 0 {
		return nil, fmt.Errorf("unmatched %c quote", quote)
	}
	if in {
		words = append(words, w.String())
	}
	return words, nil
}

// findFormat knows the common directives of "find -printf".
func findFormat(format string, p *findFile) string {
	var b strings.Builder
	for i := 0; i < len(format); i++ {
		c := format[i]
		if c != '%' && c != '\\' || i+1 == len(format) {
			b.WriteByte(c)
			continue
		}
		i++
		if c == '\\' {
			switch format[i] {
			case 'n':
				b.WriteByte('\n')
			case 't':
				b.WriteByte('\t')
			case '0':
				b.WriteByte(0)
			default:
				b.WriteByte(format[i])
			}
			continue
		}
		switch format[i] {
		case 'f':
			b.WriteString(path.Base(p.path))
		case 'h':
			b.WriteString(path.Dir(p.path))
		case 'p':
			b.WriteString(p.path)
		case 'd':
			b.WriteString(strconv.Itoa(p.depth))
		case 's':
			b.WriteString(strconv.FormatInt(p.fi.Size(), 10))
		case 'm':
			b.WriteString(strconv.FormatInt(int64(p.fi.Mode().Perm()), 8))
		case 'y':
			b.WriteString(strings.Replace(modeString(p.fi.Mode())[:1], "-", "f", 1))
		case '%':
			b.WriteByte('%')
		default:
			b.WriteString(format[i-1 : i+1])
		}
	}
	return b.String()
}
