package main

import (
	"archive/zip"
	"bufio"
	"bytes"
	"context"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"

	"mvdan.cc/sh/v3/interp"
)

// Tools that look at files: tree, du, stat, cmp, comm, dd, split, truncate,
// fold, unzip and the hex dumps.

func tree(ctx context.Context, hc interp.HandlerContext, args []string, _ interp.ExecHandlerFunc) error {
	o, args, err := opts("tree", args, "adfFL:I:P:CnN", map[string]string{"noreport": "~", "dirsfirst": "!"})
	if err != nil {
		return fail(hc, 1, "%v", err)
	}
	depth := 0
	if has(o, "L") {
		if depth, err = strconv.Atoi(o["L"]); err != nil || depth < 1 {
			return fail(hc, 1, "tree: Invalid level, must be greater than 0.")
		}
	}
	match := func(patterns, name string) bool {
		return slices.ContainsFunc(strings.Split(patterns, "|"), func(p string) bool { ok, _ := filepath.Match(p, name); return ok })
	}
	if len(args) == 0 {
		args = []string{"."}
	}
	w := bufio.NewWriter(hc.Stdout)
	defer w.Flush()
	l := &lister{color: has(o, "C") || !has(o, "n") && isTerminal(hc.Stdout), o: map[string]string{}}
	if has(o, "F") {
		l.o["F"] = ""
	}
	dirs, files, code := 0, 0, 0
	var walk func(dir, show, indent string, level int)
	walk = func(dir, show, indent string, level int) {
		entries, _ := os.ReadDir(dir)
		entries = slices.DeleteFunc(entries, func(e fs.DirEntry) bool {
			name := e.Name()
			return !has(o, "a") && strings.HasPrefix(name, ".") || has(o, "d") && !e.IsDir() ||
				has(o, "I") && match(o["I"], name) || has(o, "P") && !e.IsDir() && !match(o["P"], name)
		})
		if has(o, "!") {
			slices.SortStableFunc(entries, func(a, b fs.DirEntry) int {
				switch {
				case a.IsDir() == b.IsDir():
					return 0
				case a.IsDir():
					return -1
				}
				return 1
			})
		}
		for i, e := range entries {
			if ctx.Err() != nil {
				return
			}
			fi, err := e.Info()
			if err != nil {
				continue
			}
			branch, next := "├── ", "│   "
			if i == len(entries)-1 {
				branch, next = "└── ", "    "
			}
			name, _ := l.name(fi)
			if has(o, "f") {
				name = show + "/" + name
			}
			if fi.Mode()&fs.ModeSymlink != 0 {
				if t, err := os.Readlink(filepath.Join(dir, e.Name())); err == nil {
					name += " -> " + t
				}
			}
			fmt.Fprintf(w, "%s%s%s\n", indent, branch, name)
			if !e.IsDir() {
				files++
				continue
			}
			dirs++
			if depth == 0 || level < depth {
				walk(filepath.Join(dir, e.Name()), show+"/"+e.Name(), indent+next, level+1)
			}
		}
	}
	for _, a := range args {
		fi, err := os.Stat(abs(hc, a))
		if err != nil || !fi.IsDir() {
			fmt.Fprintf(w, "%s  [error opening dir]\n", a)
			code = 2
			continue
		}
		name := a
		if l.color {
			name = "\x1b[1;34m" + a + "\x1b[0m"
		}
		fmt.Fprintln(w, name)
		dirs++
		walk(abs(hc, a), strings.TrimSuffix(a, "/"), "", 1)
	}
	if !has(o, "~") {
		plural := func(n int, one, many string) string {
			if n == 1 {
				return "1 " + one
			}
			return strconv.Itoa(n) + " " + many
		}
		fmt.Fprintf(w, "\n%s", plural(dirs, "directory", "directories"))
		if !has(o, "d") {
			fmt.Fprintf(w, ", %s", plural(files, "file", "files"))
		}
		fmt.Fprintln(w)
	}
	return exitCode(code)
}

func du(ctx context.Context, hc interp.HandlerContext, args []string, _ interp.ExecHandlerFunc) error {
	o, args, err := opts("du", args, "ahsckmbd:x", map[string]string{
		"all": "a", "human-readable": "h", "summarize": "s", "total": "c", "bytes": "b", "max-depth": "d", "apparent-size": "~",
	})
	if err != nil {
		return fail(hc, 1, "%v", err)
	}
	depth := -1
	if has(o, "s") {
		depth = 0
	}
	if has(o, "d") {
		if depth, err = strconv.Atoi(o["d"]); err != nil {
			return fail(hc, 1, "du: invalid maximum depth '%s'", o["d"])
		}
	}
	exact := has(o, "b") || has(o, "~")
	show := func(n int64, name string) {
		s := ""
		switch {
		case has(o, "h"):
			s = humanSize(n)
		case has(o, "b"):
			s = strconv.FormatInt(n, 10)
		case has(o, "m"):
			s = strconv.FormatInt((n+1<<20-1)>>20, 10)
		default:
			s = strconv.FormatInt((n+1023)>>10, 10)
		}
		fmt.Fprintf(hc.Stdout, "%s\t%s\n", s, name)
	}
	var walk func(path, name string, level int) int64
	walk = func(path, name string, level int) int64 {
		fi, err := os.Lstat(path)
		if err != nil || ctx.Err() != nil {
			return 0
		}
		n := (fi.Size() + 4095) &^ 4095 // the blocks of a disk
		switch {
		case exact && fi.IsDir():
			n = 0
		case exact:
			n = fi.Size()
		}
		if fi.IsDir() {
			entries, _ := os.ReadDir(path)
			for _, e := range entries {
				n += walk(filepath.Join(path, e.Name()), strings.TrimSuffix(name, "/")+"/"+e.Name(), level+1)
			}
		}
		if level == 0 || (fi.IsDir() || has(o, "a")) && (depth < 0 || level <= depth) {
			show(n, name)
		}
		return n
	}
	if len(args) == 0 {
		args = []string{"."}
	}
	code, total := 0, int64(0)
	for _, a := range args {
		if _, err := os.Lstat(abs(hc, a)); err != nil {
			fmt.Fprintf(hc.Stderr, "du: cannot access '%s': %v\n", a, unwrap(err))
			code = 1
			continue
		}
		total += walk(abs(hc, a), a, 0)
	}
	if has(o, "c") {
		show(total, "total")
	}
	return exitCode(code)
}

func statCmd(_ context.Context, hc interp.HandlerContext, args []string, _ interp.ExecHandlerFunc) error {
	o, args, err := opts("stat", args, "Lc:", map[string]string{"dereference": "L", "format": "c"})
	if err != nil {
		return fail(hc, 1, "%v", err)
	}
	if len(args) == 0 {
		return fail(hc, 1, "stat: missing operand")
	}
	code := 0
	for _, a := range args {
		get := os.Lstat
		if has(o, "L") {
			get = os.Stat
		}
		fi, err := get(abs(hc, a))
		if err != nil {
			fmt.Fprintf(hc.Stderr, "stat: cannot statx '%s': %v\n", a, unwrap(err))
			code = 1
			continue
		}
		kind := "regular file"
		switch m := fi.Mode(); {
		case m.IsDir():
			kind = "directory"
		case m&fs.ModeSymlink != 0:
			kind = "symbolic link"
		case m&fs.ModeCharDevice != 0:
			kind = "character special file"
		case fi.Size() == 0:
			kind = "regular empty file"
		}
		at := fi.ModTime().Format("2006-01-02 15:04:05.000000000 -0700")
		secs := strconv.FormatInt(fi.ModTime().Unix(), 10)
		size, blocks := strconv.FormatInt(fi.Size(), 10), strconv.FormatInt((fi.Size()+4095)/4096*8, 10)
		quoted := "'" + a + "'"
		if t, err := os.Readlink(abs(hc, a)); err == nil {
			quoted += " -> '" + t + "'"
		}
		format := o["c"]
		if !has(o, "c") {
			format = "  File: %n\n  Size: %-10s\tBlocks: %-10b IO Block: %-6o %F\nAccess: (%04a/%A)  Uid: (%5u/%8U)   Gid: (%5g/%8G)\nModify: %y"
			quoted = strings.Trim(quoted, "'")
		}
		fields := map[byte]string{
			'n': a, 'N': quoted, 's': size, 'b': blocks, 'B': "512", 'o': "4096", 'F': kind, 'h': "1",
			'a': strconv.FormatUint(uint64(fi.Mode().Perm()), 8), 'A': modeString(fi.Mode()), 'u': "0", 'g': "0", 'U': "root", 'G': "root",
			'x': at, 'y': at, 'z': at, 'w': at, 'X': secs, 'Y': secs, 'Z': secs, 'W': secs, '%': "%",
		}
		if !has(o, "c") {
			fields['n'] = quoted
		}
		var b strings.Builder
		for i := 0; i < len(format); i++ {
			if format[i] != '%' || i == len(format)-1 {
				b.WriteByte(format[i])
				continue
			}
			j := i + 1
			for j < len(format)-1 && strings.IndexByte("-0123456789", format[j]) >= 0 {
				j++
			}
			v, ok := fields[format[j]]
			switch width := format[i+1 : j]; {
			case !ok:
				b.WriteByte('?')
			case strings.HasPrefix(width, "0"):
				n, _ := strconv.Atoi(width)
				b.WriteString(strings.Repeat("0", max(0, n-len(v))) + v)
			default:
				b.WriteString(fmt.Sprintf("%"+width+"s", v))
			}
			i = j
		}
		fmt.Fprintln(hc.Stdout, b.String())
	}
	return exitCode(code)
}

func cmpCmd(_ context.Context, hc interp.HandlerContext, args []string, _ interp.ExecHandlerFunc) error {
	o, args, err := opts("cmp", args, "sbl", map[string]string{"silent": "s", "quiet": "s"})
	if err != nil {
		return fail(hc, 2, "%v", err)
	}
	if len(args) == 1 {
		args = append(args, "-")
	}
	if len(args) != 2 {
		return fail(hc, 2, "cmp: missing operand after 'cmp'")
	}
	var data [2][]byte
	for i, a := range args {
		if data[i], err = readInput(hc, a); err != nil {
			return fail(hc, 2, "cmp: %s: %v", a, unwrap(err))
		}
	}
	a, b := data[0], data[1]
	n := 0
	for n < min(len(a), len(b)) && a[n] == b[n] {
		n++
	}
	switch {
	case n == len(a) && n == len(b):
		return nil
	case has(o, "s"):
	case n == len(a) || n == len(b):
		short := args[0]
		if n == len(b) {
			short = args[1]
		}
		line := bytes.Count(a[:n], []byte("\n"))
		where := fmt.Sprintf("byte %d, line %d", n, line)
		if n == 0 {
			fmt.Fprintf(hc.Stderr, "cmp: EOF on %s which is empty\n", short)
			break
		}
		if a[n-1] != '\n' {
			where = fmt.Sprintf("byte %d, in line %d", n, line+1)
		}
		fmt.Fprintf(hc.Stderr, "cmp: EOF on %s after %s\n", short, where)
	default:
		fmt.Fprintf(hc.Stdout, "%s %s differ: byte %d, line %d\n", args[0], args[1], n+1, bytes.Count(a[:n], []byte("\n"))+1)
	}
	return interp.ExitStatus(1)
}

func comm(_ context.Context, hc interp.HandlerContext, args []string, _ interp.ExecHandlerFunc) error {
	o, args, err := opts("comm", args, "123", nil)
	if err != nil {
		return fail(hc, 1, "%v", err)
	}
	if len(args) != 2 {
		return fail(hc, 1, "comm: two files are needed")
	}
	var l [2][]string
	for i, a := range args {
		b, err := readInput(hc, a)
		if err != nil {
			return fail(hc, 1, "comm: %s: %v", a, unwrap(err))
		}
		l[i] = lines(bytes.NewReader(b))
	}
	w := bufio.NewWriter(hc.Stdout)
	defer w.Flush()
	column := func(n int, s string) {
		if has(o, strconv.Itoa(n)) {
			return
		}
		for i := 1; i < n; i++ {
			if !has(o, strconv.Itoa(i)) {
				w.WriteByte('\t')
			}
		}
		w.WriteString(s + "\n")
	}
	a, b := l[0], l[1]
	for len(a) > 0 || len(b) > 0 {
		switch {
		case len(b) == 0 || len(a) > 0 && a[0] < b[0]:
			column(1, a[0])
			a = a[1:]
		case len(a) == 0 || b[0] < a[0]:
			column(2, b[0])
			b = b[1:]
		default:
			column(3, a[0])
			a, b = a[1:], b[1:]
		}
	}
	return nil
}

func dd(ctx context.Context, hc interp.HandlerContext, args []string, _ interp.ExecHandlerFunc) error {
	o := map[string]string{"bs": "512", "ibs": "", "count": "", "skip": "0", "seek": "0", "if": "-", "of": "-", "status": "", "conv": "", "obs": "", "iflag": "", "oflag": ""}
	for _, a := range args {
		k, v, ok := strings.Cut(a, "=")
		if _, known := o[k]; !ok || !known {
			return fail(hc, 1, "dd: unrecognized operand '%s'", a)
		}
		o[k] = v
	}
	if o["ibs"] != "" {
		o["bs"] = o["ibs"]
	}
	num := map[string]int{"count": -1}
	for _, k := range []string{"bs", "count", "skip", "seek"} {
		if o[k] == "" {
			continue
		}
		n, err := sizeArg(o[k])
		if err != nil || n < 0 || k == "bs" && n == 0 {
			return fail(hc, 1, "dd: invalid number: '%s'", o[k])
		}
		num[k] = n
	}
	bs := num["bs"]
	in, err := openInput(hc, o["if"])
	if err != nil {
		return fail(hc, 1, "dd: failed to open '%s': %v", o["if"], unwrap(err))
	}
	defer in.Close()
	flag := os.O_CREATE | os.O_WRONLY
	if num["seek"] == 0 && !strings.Contains(o["conv"], "notrunc") {
		flag |= os.O_TRUNC
	}
	out, err := openOutput(hc, o["of"], flag)
	if err != nil {
		return fail(hc, 1, "dd: failed to open '%s': %v", o["of"], unwrap(err))
	}
	defer out.Close()
	if s, ok := out.(io.Seeker); ok && num["seek"] > 0 {
		s.Seek(int64(num["seek"]*bs), io.SeekStart)
	}
	if _, err := io.CopyN(io.Discard, in, int64(num["skip"]*bs)); err != nil && !errors.Is(err, io.EOF) {
		return fail(hc, 1, "dd: %v", unwrap(err))
	}
	start, full, part, total := time.Now(), 0, 0, 0
	buf := make([]byte, bs)
	for i := 0; i != num["count"] && ctx.Err() == nil; i++ {
		n, err := io.ReadFull(in, buf)
		if n > 0 {
			if _, werr := out.Write(buf[:n]); werr != nil {
				return fail(hc, 1, "dd: error writing '%s': %v", o["of"], unwrap(werr))
			}
			total += n
		}
		if n == bs {
			full++
		} else if n > 0 {
			part++
		}
		if err != nil {
			break
		}
	}
	if o["status"] == "none" {
		return nil
	}
	fmt.Fprintf(hc.Stderr, "%d+%d records in\n%d+%d records out\n", full, part, full, part)
	if o["status"] == "noxfer" {
		return nil
	}
	human := func(f float64) string {
		units := []string{"B", "kB", "MB", "GB"}
		i := 0
		for ; f >= 1000 && i < len(units)-1; i++ {
			f /= 1000
		}
		if f < 10 {
			return fmt.Sprintf("%.1f %s", f, units[i])
		}
		return fmt.Sprintf("%.0f %s", f, units[i])
	}
	sizes := ""
	if total >= 1000 {
		sizes = " (" + human(float64(total))
		if total >= 1024 {
			h := humanSize(int64(total))
			sizes += ", " + h[:len(h)-1] + " " + h[len(h)-1:] + "iB"
		}
		sizes += ")"
	}
	secs := max(time.Since(start).Seconds(), 1e-6)
	fmt.Fprintf(hc.Stderr, "%d bytes%s copied, %.6g s, %s/s\n", total, sizes, secs, human(float64(total)/secs))
	return nil
}

func truncate(_ context.Context, hc interp.HandlerContext, args []string, _ interp.ExecHandlerFunc) error {
	o, args, err := opts("truncate", args, "cs:", map[string]string{"size": "s", "no-create": "c"})
	if err != nil {
		return fail(hc, 1, "%v", err)
	}
	if !has(o, "s") || len(args) == 0 {
		return fail(hc, 1, "truncate: you must specify '--size' and a file")
	}
	s := o["s"]
	rel := strings.HasPrefix(s, "+") || strings.HasPrefix(s, "-")
	n, err := sizeArg(strings.TrimLeft(s, "+-"))
	if err != nil {
		return fail(hc, 1, "truncate: Invalid number: '%s'", s)
	}
	for _, a := range args {
		p := abs(hc, a)
		fi, err := os.Stat(p)
		if err != nil {
			if has(o, "c") {
				continue
			}
			f, err := os.Create(p)
			if err != nil {
				return fail(hc, 1, "truncate: cannot open '%s' for writing: %v", a, unwrap(err))
			}
			f.Close()
			fi, _ = os.Stat(p)
		}
		size := int64(n)
		switch {
		case rel && s[0] == '-':
			size = max(0, fi.Size()-size)
		case rel:
			size += fi.Size()
		}
		if err := os.Truncate(p, size); err != nil {
			return fail(hc, 1, "truncate: failed to truncate '%s': %v", a, unwrap(err))
		}
	}
	return nil
}

func split(_ context.Context, hc interp.HandlerContext, args []string, _ interp.ExecHandlerFunc) error {
	o, args, err := opts("split", args, "l:b:da:+:", map[string]string{
		"lines": "l", "bytes": "b", "numeric-suffixes": "d", "suffix-length": "a", "additional-suffix": "+",
	})
	if err != nil {
		return fail(hc, 1, "%v", err)
	}
	src, prefix := "-", "x"
	if len(args) > 0 {
		src = args[0]
	}
	if len(args) > 1 {
		prefix = args[1]
	}
	data, err := readInput(hc, src)
	if err != nil {
		return fail(hc, 1, "split: cannot open '%s' for reading: %v", src, unwrap(err))
	}
	width := 2
	if has(o, "a") {
		if width, err = strconv.Atoi(o["a"]); err != nil || width < 1 {
			return fail(hc, 1, "split: invalid suffix length: '%s'", o["a"])
		}
	}
	perFile, unit := 1000, "l"
	if has(o, "b") {
		unit = "b"
	}
	if has(o, unit) {
		if perFile, err = sizeArg(o[unit]); err != nil || perFile < 1 {
			return fail(hc, 1, "split: invalid number: '%s'", o[unit])
		}
	}
	for i := 0; len(data) > 0; i++ {
		n := min(perFile, len(data))
		if unit == "l" {
			n = 0
			for range perFile {
				j := bytes.IndexByte(data[n:], '\n')
				if j < 0 {
					n = len(data)
					break
				}
				if n += j + 1; n == len(data) {
					break
				}
			}
		}
		base, first := 26, byte('a')
		if has(o, "d") {
			base, first = 10, '0'
		}
		suffix, k := make([]byte, width), i
		for j := width - 1; j >= 0; j-- {
			suffix[j] = first + byte(k%base)
			k /= base
		}
		if k > 0 {
			return fail(hc, 1, "split: output file suffixes exhausted")
		}
		name := prefix + string(suffix) + o["+"]
		if err := os.WriteFile(abs(hc, name), data[:n], 0o644); err != nil {
			return fail(hc, 1, "split: %s: %v", name, unwrap(err))
		}
		data = data[n:]
	}
	return nil
}

func fold(_ context.Context, hc interp.HandlerContext, args []string, _ interp.ExecHandlerFunc) error {
	o, args, err := opts("fold", args, "bsw:", map[string]string{"width": "w", "spaces": "s", "bytes": "b"})
	if err != nil {
		return fail(hc, 1, "%v", err)
	}
	width := 80
	if has(o, "w") {
		if width, err = strconv.Atoi(o["w"]); err != nil || width < 1 {
			return fail(hc, 1, "fold: invalid number of columns: '%s'", o["w"])
		}
	}
	w := bufio.NewWriter(hc.Stdout)
	defer w.Flush()
	return inputs(hc, "fold", args, func(_ string, r io.Reader) error {
		b, err := io.ReadAll(r)
		if err != nil {
			return err
		}
		for l := range strings.Lines(string(b)) {
			l, end := strings.CutSuffix(l, "\n")
			rest := []rune(l)
			for len(rest) > width {
				n := width
				if has(o, "s") {
					for i := width - 1; i >= 0; i-- {
						if rest[i] == ' ' {
							n = i + 1
							break
						}
					}
				}
				w.WriteString(string(rest[:n]) + "\n")
				rest = rest[n:]
			}
			w.WriteString(string(rest))
			if end {
				w.WriteByte('\n')
			}
		}
		return nil
	})
}

func nproc(_ context.Context, hc interp.HandlerContext, _ []string, _ interp.ExecHandlerFunc) error {
	return put(hc.Stdout, "1") // Go in Wasm has one thread
}

func tty(_ context.Context, hc interp.HandlerContext, _ []string, _ interp.ExecHandlerFunc) error {
	if !fromTerminal(hc.Stdin) {
		put(hc.Stdout, "not a tty")
		return interp.ExitStatus(1)
	}
	return put(hc.Stdout, "/dev/pts/0")
}

func unzip(_ context.Context, hc interp.HandlerContext, args []string, _ interp.ExecHandlerFunc) error {
	o, args, err := opts("unzip", args, "lpoqnjd:", nil)
	if err != nil {
		return fail(hc, 10, "%v", err)
	}
	if len(args) == 0 {
		return fail(hc, 10, "usage: unzip [-lpoqnj] [-d <directory>] <file.zip> [<name>...]")
	}
	r, err := zip.OpenReader(abs(hc, args[0]))
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return fail(hc, 9, "unzip:  cannot find or open %s.", args[0])
		}
		return fail(hc, 9, "unzip:  %s: %v", args[0], err)
	}
	defer r.Close()
	say := func(format string, a ...any) {
		if !has(o, "q") && !has(o, "p") {
			fmt.Fprintf(hc.Stdout, format, a...)
		}
	}
	say("Archive:  %s\n", args[0])
	dir := abs(hc, o["d"])
	if has(o, "l") {
		say("  Length      Date    Time    Name\n---------  ---------- -----   ----\n")
	}
	total, n := uint64(0), 0
	for _, f := range r.File {
		if len(args) > 1 && !slices.ContainsFunc(args[1:], func(p string) bool { ok, _ := filepath.Match(p, f.Name); return ok }) {
			continue
		}
		n++
		total += f.UncompressedSize64
		if has(o, "l") {
			fmt.Fprintf(hc.Stdout, "%9d  %s   %s\n", f.UncompressedSize64, f.Modified.Format("2006-01-02 15:04"), f.Name)
			continue
		}
		name := f.Name
		if !filepath.IsLocal(strings.TrimSuffix(name, "/")) {
			return fail(hc, 2, "unzip: %s: the name points outside of the directory", name)
		}
		if has(o, "j") {
			name = filepath.Base(name)
		}
		p := filepath.Join(dir, name)
		if f.FileInfo().IsDir() {
			if !has(o, "p") && !has(o, "j") {
				say("   creating: %s\n", filepath.Join(o["d"], name)+"/")
				os.MkdirAll(p, 0o755)
			}
			continue
		}
		src, err := f.Open()
		if err != nil {
			return fail(hc, 3, "unzip: %s: %v", name, err)
		}
		if has(o, "p") {
			_, err = io.Copy(hc.Stdout, src)
			src.Close()
			if err != nil {
				return fail(hc, 3, "unzip: %s: %v", name, err)
			}
			continue
		}
		if _, err := os.Stat(p); err == nil && has(o, "n") {
			src.Close()
			continue
		}
		say("  inflating: %s\n", filepath.Join(o["d"], name))
		os.MkdirAll(filepath.Dir(p), 0o755)
		dst, err := os.OpenFile(p, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, f.Mode().Perm()|0o600)
		if err == nil {
			_, err = io.Copy(dst, src)
			err = errors.Join(err, dst.Close())
		}
		src.Close()
		if err != nil {
			return fail(hc, 3, "unzip: %s: %v", name, unwrap(err))
		}
	}
	if has(o, "l") {
		files := "files"
		if n == 1 {
			files = "file"
		}
		say("---------                     -------\n%9d                     %d %s\n", total, n, files)
	}
	if n == 0 && len(args) > 1 {
		return fail(hc, 11, "caution: filename not matched:  %s", args[1])
	}
	return nil
}

// hexIn reads the input of a hex dump, up to limit bytes (0: all) after skip.
func hexIn(hc interp.HandlerContext, name string, files []string, skip, limit int) ([]byte, error) {
	var buf bytes.Buffer
	err := inputs(hc, name, files, func(_ string, r io.Reader) error {
		if limit > 0 {
			r = io.LimitReader(r, int64(skip+limit-buf.Len()))
		}
		_, err := buf.ReadFrom(r)
		return err
	})
	b := buf.Bytes()
	return b[min(skip, len(b)):], err
}

func printable(b []byte) string {
	s := make([]byte, len(b))
	for i, c := range b {
		if s[i] = c; c < ' ' || c > '~' {
			s[i] = '.'
		}
	}
	return string(s)
}

// hexRows calls row for every width bytes. A row like the one before it is a
// "*", unless all is set. It gives the offset behind the last byte.
func hexRows(w io.Writer, b []byte, width, off int, all bool, row func(off int, b []byte)) int {
	var last []byte
	star := false
	for len(b) > 0 {
		r := b[:min(width, len(b))]
		b = b[len(r):]
		if !all && last != nil && len(r) == width && bytes.Equal(r, last) {
			if !star {
				fmt.Fprintln(w, "*")
			}
			star = true
		} else {
			star = false
			row(off, r)
		}
		last = r
		off += len(r)
	}
	return off
}

func hexdump(_ context.Context, hc interp.HandlerContext, args []string, _ interp.ExecHandlerFunc) error {
	o, args, err := opts("hexdump", args, "Cvn:s:", map[string]string{"canonical": "C", "no-squeezing": "v", "length": "n", "skip": "s"})
	if err != nil {
		return fail(hc, 1, "%v", err)
	}
	skip, _ := sizeArg("0" + o["s"])
	limit, _ := sizeArg("0" + o["n"])
	b, err := hexIn(hc, "hexdump", args, skip, limit)
	if err != nil {
		return err
	}
	w := bufio.NewWriter(hc.Stdout)
	defer w.Flush()
	if !has(o, "C") {
		end := hexRows(w, b, 16, skip, has(o, "v"), func(off int, b []byte) {
			fmt.Fprintf(w, "%07x", off)
			for i := 0; i < 16; i += 2 {
				switch {
				case i+1 < len(b):
					fmt.Fprintf(w, " %02x%02x", b[i+1], b[i])
				case i < len(b):
					fmt.Fprintf(w, " 00%02x", b[i])
				default:
					w.WriteString("     ")
				}
			}
			fmt.Fprintln(w)
		})
		if len(b) > 0 {
			fmt.Fprintf(w, "%07x\n", end)
		}
		return nil
	}
	end := hexRows(w, b, 16, skip, has(o, "v"), func(off int, b []byte) {
		s := hex.EncodeToString(b) + strings.Repeat(" ", 32-2*len(b))
		fmt.Fprintf(w, "%08x ", off)
		for i := 0; i < 32; i += 2 {
			if i == 16 {
				w.WriteByte(' ')
			}
			w.WriteString(" " + s[i:i+2])
		}
		fmt.Fprintf(w, "  |%s|\n", printable(b))
	})
	if len(b) > 0 {
		fmt.Fprintf(w, "%08x\n", end)
	}
	return nil
}

func xxd(_ context.Context, hc interp.HandlerContext, args []string, _ interp.ExecHandlerFunc) error {
	o, args, err := opts("xxd", args, "prul:s:c:g:", nil)
	if err != nil {
		return fail(hc, 1, "%v", err)
	}
	skip, _ := sizeArg("0" + o["s"])
	limit, _ := sizeArg("0" + o["l"])
	b, err := hexIn(hc, "xxd", args, skip, limit)
	if err != nil {
		return err
	}
	w := bufio.NewWriter(hc.Stdout)
	defer w.Flush()
	if has(o, "r") {
		var text strings.Builder
		for _, l := range lines(bytes.NewReader(b)) {
			if !has(o, "p") { // "00000000: 6162 63  abc"
				_, l, _ = strings.Cut(l, ":")
				l, _, _ = strings.Cut(strings.TrimLeft(l, " "), "  ")
			}
			text.WriteString(strings.Join(strings.Fields(l), ""))
		}
		out, err := hex.DecodeString(text.String())
		w.Write(out)
		if err != nil {
			return fail(hc, 1, "xxd: %v", err)
		}
		return nil
	}
	format, cols, group := "%02x", 16, 2
	if has(o, "u") {
		format = "%02X"
	}
	if has(o, "p") {
		cols = 30
	}
	if n, err := strconv.Atoi(o["c"]); err == nil && n > 0 {
		cols = n
	}
	if n, err := strconv.Atoi(o["g"]); err == nil && n > 0 {
		group = n
	}
	hexRows(w, b, cols, skip, true, func(off int, b []byte) {
		if has(o, "p") {
			fmt.Fprintf(w, format+"\n", b)
			return
		}
		fmt.Fprintf(w, "%08x:", off)
		for i := range cols {
			if i%group == 0 {
				w.WriteByte(' ')
			}
			if i < len(b) {
				fmt.Fprintf(w, format, b[i])
			} else {
				w.WriteString("  ")
			}
		}
		fmt.Fprintf(w, "  %s\n", printable(b))
	})
	return nil
}

func od(_ context.Context, hc interp.HandlerContext, args []string, _ interp.ExecHandlerFunc) error {
	o, args, err := opts("od", args, "A:t::N:j:vcxbw:", map[string]string{"address-radix": "A", "format": "t", "read-bytes": "N", "skip-bytes": "j", "output-duplicates": "v", "width": "w"})
	if err != nil {
		return fail(hc, 1, "%v", err)
	}
	formats := strings.Fields(o["t"])
	for f, t := range map[string]string{"c": "c", "x": "x2", "b": "o1"} {
		if has(o, f) {
			formats = append(formats, t)
		}
	}
	if len(formats) == 0 {
		formats = []string{"o2"}
	}
	type format struct {
		kind  byte
		size  int
		text  bool
		width int // of a field
	}
	var fields []format
	for _, t := range formats {
		f := format{kind: t[0], size: 4}
		t, f.text = strings.CutSuffix(t[1:], "z")
		switch f.kind {
		case 'c', 'a':
			f.size = 1
		case 'x', 'o', 'd', 'u':
			if n, ok := map[string]int{"C": 1, "S": 2, "I": 4, "L": 8, "1": 1, "2": 2, "4": 4, "8": 8}[t]; ok {
				f.size = n
			} else if t != "" {
				return fail(hc, 1, "od: invalid type string '%s'", o["t"])
			}
		default:
			return fail(hc, 1, "od: invalid type string '%s'", o["t"])
		}
		f.width = map[byte]map[int]int{
			'c': {1: 3}, 'a': {1: 3}, 'x': {1: 2, 2: 4, 4: 8, 8: 16}, 'o': {1: 3, 2: 6, 4: 11, 8: 22},
			'd': {1: 4, 2: 6, 4: 11, 8: 20}, 'u': {1: 3, 2: 5, 4: 10, 8: 20},
		}[f.kind][f.size]
		fields = append(fields, f)
	}
	skip, _ := sizeArg("0" + o["j"])
	limit, _ := sizeArg("0" + o["N"])
	b, err := hexIn(hc, "od", args, skip, limit)
	if err != nil {
		return err
	}
	width := 16
	if n, err := strconv.Atoi(o["w"]); err == nil && n > 0 {
		width = n
	}
	w := bufio.NewWriter(hc.Stdout)
	defer w.Flush()
	address := func(off int) string {
		switch o["A"] {
		case "n":
			return ""
		case "x":
			return fmt.Sprintf("%06x", off)
		case "d":
			return fmt.Sprintf("%07d", off)
		}
		return fmt.Sprintf("%07o", off)
	}
	// Fields of several formats line up under each other.
	perByte := 0
	for _, f := range fields {
		perByte = max(perByte, (f.width+f.size)/f.size)
	}
	end := hexRows(w, b, width, skip, has(o, "v"), func(off int, b []byte) {
		for i, f := range fields {
			if i == 0 {
				w.WriteString(address(off))
			} else {
				w.WriteString(strings.Repeat(" ", len(address(off))))
			}
			column := f.width + 1
			if len(fields) > 1 {
				column = perByte * f.size
			}
			for j := 0; j < width; j += f.size {
				if j >= len(b) {
					if f.text {
						w.WriteString(strings.Repeat(" ", column))
					}
					continue
				}
				var v uint64
				for k := min(f.size, len(b)-j) - 1; k >= 0; k-- {
					v = v<<8 | uint64(b[j+k])
				}
				s := ""
				switch f.kind {
				case 'x':
					s = fmt.Sprintf("%0*x", f.width, v)
				case 'o':
					s = fmt.Sprintf("%0*o", f.width, v)
				case 'u':
					s = strconv.FormatUint(v, 10)
				case 'd':
					shift := 64 - 8*f.size
					s = strconv.FormatInt(int64(v<<shift)>>shift, 10)
				default:
					s = odChar(byte(v))
				}
				fmt.Fprintf(w, "%*s", column, s)
			}
			if f.text {
				fmt.Fprintf(w, "  >%s<", printable(b))
			}
			fmt.Fprintln(w)
		}
	})
	if a := address(end); a != "" {
		fmt.Fprintln(w, a)
	}
	return nil
}

func odChar(c byte) string {
	if i := strings.IndexByte("\x00\a\b\t\n\v\f\r", c); i >= 0 {
		return `\` + "0abtnvfr"[i:i+1]
	}
	if c < ' ' || c > '~' {
		return fmt.Sprintf("%03o", c)
	}
	return string(c)
}
