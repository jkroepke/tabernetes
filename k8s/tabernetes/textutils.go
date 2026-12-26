package main

import (
	"bufio"
	"bytes"
	"cmp"
	"context"
	"fmt"
	"io"
	"io/fs"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode"

	"mvdan.cc/sh/v3/interp"
	"mvdan.cc/sh/v3/pattern"
)

// The tools that read text: cat, grep, head, tail, sort, tr, tac, rev and nl.

func scan(r io.Reader) *bufio.Scanner {
	sc := bufio.NewScanner(r)
	sc.Buffer(nil, 64<<20)
	return sc
}

// put writes a line. A failed write ends the command like SIGPIPE does:
// Ctrl-C, or a "| head" that read enough.
func put(w io.Writer, parts ...string) error {
	if _, err := io.WriteString(w, strings.Join(parts, "")+"\n"); err != nil {
		return interp.ExitStatus(141)
	}
	return nil
}

func cat(_ context.Context, hc interp.HandlerContext, args []string, _ interp.ExecHandlerFunc) error {
	o, args, err := opts("cat", args, "nubsvetAET", map[string]string{
		"number": "n", "number-nonblank": "b", "squeeze-blank": "s", "show-all": "A", "show-ends": "E", "show-tabs": "T",
		"show-nonprinting": "v",
	})
	if err != nil {
		return fail(hc, 2, "%v", err)
	}
	show, ends, tabs := has(o, "v") || has(o, "e") || has(o, "t") || has(o, "A"),
		has(o, "E") || has(o, "e") || has(o, "A"), has(o, "T") || has(o, "t") || has(o, "A")
	byLine := has(o, "n") || has(o, "b") || has(o, "s") || show || ends || tabs
	n, blank := 0, false
	return inputs(hc, "cat", args, func(_ string, r io.Reader) error {
		if byLine {
			for sc := scan(r); sc.Scan(); {
				l := sc.Text()
				if l == "" && blank && has(o, "s") {
					continue
				}
				blank = l == ""
				num := ""
				if has(o, "b") && l != "" || has(o, "n") && !has(o, "b") {
					n++
					num = fmt.Sprintf("%6d\t", n)
				}
				if show {
					l = visible(l)
				}
				if tabs {
					l = strings.ReplaceAll(l, "\t", "^I")
				}
				if ends {
					l += "$"
				}
				if err := put(hc.Stdout, num, l); err != nil {
					return err
				}
			}
			return nil
		}
		if _, err := io.Copy(hc.Stdout, r); err != nil {
			return interp.ExitStatus(141)
		}
		return nil
	})
}

// visible is "cat -v": ^X for control characters.
func visible(s string) string {
	var b strings.Builder
	for _, c := range s {
		if c < ' ' && c != '\t' || c == 0x7f {
			b.WriteByte('^')
			c ^= 0x40
		}
		b.WriteRune(c)
	}
	return b.String()
}

func nl(ctx context.Context, hc interp.HandlerContext, args []string, _ interp.ExecHandlerFunc) error {
	o, args, err := opts("nl", args, "b:", nil)
	if err != nil {
		return fail(hc, 2, "%v", err)
	}
	n := 0
	return inputs(hc, "nl", args, func(_ string, r io.Reader) error {
		for sc := scan(r); sc.Scan(); {
			num := strings.Repeat(" ", 7)
			if l := sc.Text(); l != "" || o["b"] == "a" {
				n++
				num = fmt.Sprintf("%6d\t", n)
			}
			if err := put(hc.Stdout, num, sc.Text()); err != nil {
				return err
			}
		}
		return nil
	})
}

func tac(_ context.Context, hc interp.HandlerContext, args []string, _ interp.ExecHandlerFunc) error {
	return inputs(hc, "tac", args, func(_ string, r io.Reader) error {
		for _, l := range slices.Backward(lines(r)) {
			if err := put(hc.Stdout, l); err != nil {
				return err
			}
		}
		return nil
	})
}

func rev(_ context.Context, hc interp.HandlerContext, args []string, _ interp.ExecHandlerFunc) error {
	return inputs(hc, "rev", args, func(_ string, r io.Reader) error {
		for sc := scan(r); sc.Scan(); {
			l := []rune(sc.Text())
			slices.Reverse(l)
			if err := put(hc.Stdout, string(l)); err != nil {
				return err
			}
		}
		return nil
	})
}

const grepUsage = "usage: grep [-EFivwxnclLoqhHrs] [-m n] [-A n] [-B n] [-C n] [-e pattern | -f file | pattern] [file...]"

func grep(_ context.Context, hc interp.HandlerContext, args []string, _ interp.ExecHandlerFunc) error {
	// + % / ~ are long options without a short one
	o, args, err := opts("grep", args, "ivcnEFGPoqwxlLhHrRsaIUye::f::m:A:B:C:#+::%::/::~", map[string]string{
		"ignore-case": "i", "invert-match": "v", "count": "c", "regexp": "e", "file": "f", "line-number": "n",
		"extended-regexp": "E", "fixed-strings": "F", "basic-regexp": "G", "perl-regexp": "P", "only-matching": "o",
		"quiet": "q", "silent": "q", "word-regexp": "w", "line-regexp": "x", "files-with-matches": "l",
		"files-without-match": "L", "no-filename": "h", "with-filename": "H", "recursive": "r", "dereference-recursive": "r",
		"no-messages": "s", "text": "a", "max-count": "m", "after-context": "A", "before-context": "B", "context": "C",
		"color": "~", "colour": "~", "include": "+", "exclude": "%", "exclude-dir": "/",
		"line-buffered": "U",
	})
	if err != nil {
		return fail(hc, 2, "%v", err)
	}
	pats, given := o["e"], has(o, "e")
	for _, f := range strings.Split(o["f"], "\n") {
		if !has(o, "f") {
			break
		}
		b, err := os.ReadFile(abs(hc, f))
		if err != nil {
			return fail(hc, 2, "grep: %s: %v", f, unwrap(err))
		}
		if given {
			pats += "\n"
		}
		pats, given = pats+strings.TrimSuffix(string(b), "\n"), true
	}
	if !given {
		if len(args) == 0 {
			return fail(hc, 2, grepUsage)
		}
		pats, args = args[0], args[1:]
	}
	re, err := grepRegexp(pats, o)
	if err != nil {
		return fail(hc, 2, "grep: %v", err)
	}
	g := &grepper{hc: hc, o: o, re: re, max: -1}
	for k, n := range map[string]*int{"m": &g.max, "A": &g.after, "B": &g.before} {
		if !has(o, k) && k != "m" {
			k = "C"
			if !has(o, k) {
				k = "#"
			}
		}
		if has(o, k) {
			if *n, err = strconv.Atoi(o[k]); err != nil {
				return fail(hc, 2, "grep: %s: invalid number", o[k])
			}
		}
	}
	c := o["~"]
	g.color = has(o, "~") && (c == "always" || c != "never" && isTerminal(hc.Stdout))

	recursive := has(o, "r") || has(o, "R")
	given = len(args) > 0
	if !given {
		args = []string{"-"}
		if recursive {
			args = []string{"."}
		}
	}
	g.names = (len(args) > 1 || recursive || has(o, "H")) && !has(o, "h")
	bad := func(name string, err error) {
		if !has(o, "s") {
			fmt.Fprintf(hc.Stderr, "grep: %s: %v\n", name, unwrap(err))
		}
		g.failed = true
	}
	file := func(name, shown string) error {
		f, err := os.Open(abs(hc, name))
		if err != nil {
			bad(name, err)
			return nil
		}
		defer f.Close()
		return g.file(shown, f)
	}
	for _, a := range args {
		if a == "-" {
			err = g.file("(standard input)", stdinOf(hc))
		} else if fi, serr := os.Stat(abs(hc, a)); serr != nil {
			bad(a, serr)
		} else if !fi.IsDir() {
			err = file(a, a)
		} else if !recursive {
			fmt.Fprintf(hc.Stderr, "grep: %s: Is a directory\n", a)
		} else {
			err = fs.WalkDir(os.DirFS(abs(hc, a)), ".", func(p string, d fs.DirEntry, err error) error {
				if err != nil {
					bad(p, err)
					return nil
				}
				if d.IsDir() {
					if p != "." && has(o, "/") && globMatch(o["/"], d.Name()) {
						return fs.SkipDir
					}
					return nil
				}
				if d.Type()&fs.ModeCharDevice != 0 { // /dev/zero never ends
					return nil
				}
				if has(o, "+") && !globMatch(o["+"], d.Name()) || has(o, "%") && globMatch(o["%"], d.Name()) {
					return nil
				}
				shown := p
				if given {
					shown = strings.TrimSuffix(a, "/") + "/" + p
				}
				return file(filepath.Join(a, p), shown)
			})
		}
		if err != nil {
			return err
		}
	}
	switch {
	case g.found && (!g.failed || has(o, "q")):
		return nil
	case g.failed:
		return interp.ExitStatus(2)
	}
	return interp.ExitStatus(1)
}

// globMatch tells whether name matches one of the patterns, one per line.
func globMatch(patterns, name string) bool {
	for _, p := range strings.Split(patterns, "\n") {
		if re, err := globRegexp(p, false); err == nil && re.MatchString(name) {
			return true
		}
	}
	return false
}

func globRegexp(p string, fold bool) (*regexp.Regexp, error) {
	mode := pattern.EntireString
	if fold {
		mode |= pattern.NoGlobCase
	}
	s, err := pattern.Regexp(p, mode)
	if err != nil {
		return nil, err
	}
	return regexp.Compile(s)
}

// grepRegexp makes one regular expression of the patterns, one per line.
func grepRegexp(pats string, o map[string]string) (*regexp.Regexp, error) {
	var alts []string
	for _, p := range strings.Split(pats, "\n") {
		switch {
		case has(o, "F"):
			p = regexp.QuoteMeta(p)
		case !has(o, "P"):
			s, err := posixSyntax(p, has(o, "E"))
			if err != nil {
				return nil, err
			}
			p = s
		}
		alts = append(alts, "(?:"+p+")")
	}
	s := strings.Join(alts, "|")
	switch {
	case has(o, "x"):
		s = "^(?:" + s + ")$"
	case has(o, "w"):
		s = `(?:^|\b)(?:` + s + `)(?:\b|$)`
	}
	if has(o, "i") || has(o, "y") {
		s = "(?i)" + s
	}
	re, err := regexp.Compile(s)
	if err != nil {
		return nil, fmt.Errorf("invalid regular expression %q: %s", pats, strings.TrimPrefix(err.Error(), "error parsing regexp: "))
	}
	if !has(o, "P") {
		re.Longest()
	}
	return re, nil
}

type grepper struct {
	hc            interp.HandlerContext
	o             map[string]string
	re            *regexp.Regexp
	max           int
	after, before int
	names, color  bool
	found, failed bool
	printed       bool // a group of lines, for the "--" before the next one
}

func (g *grepper) file(name string, r io.Reader) error {
	w, o := g.hc.Stdout, g.o
	in := bufio.NewReaderSize(r, 32<<10)
	binary := false
	if start, _ := in.Peek(1); len(start) > 0 {
		start, _ = in.Peek(in.Buffered())
		binary = bytes.IndexByte(start, 0) >= 0 && !has(o, "a")
	}
	if binary && has(o, "I") {
		return nil
	}
	out := func(sep string, n int, l string) error {
		var b strings.Builder
		if g.names {
			g.paint(&b, "35", name)
			g.paint(&b, "36", sep)
		}
		if has(o, "n") {
			g.paint(&b, "32", strconv.Itoa(n))
			g.paint(&b, "36", sep)
		}
		return put(w, b.String(), l)
	}
	n := 0
	var before []string
	after, last := 0, 0 // lines of context to come, last line printed
	sc := scan(in)
	for i := 1; (g.max < 0 || n < g.max || after > 0) && sc.Scan(); i++ {
		l := sc.Text()
		if (g.max >= 0 && n >= g.max) || g.re.MatchString(l) == has(o, "v") {
			switch {
			case after > 0:
				after--
				last = i
				if err := out("-", i, l); err != nil {
					return err
				}
			case g.before > 0:
				if before = append(before, l); len(before) > g.before {
					before = before[1:]
				}
			}
			continue
		}
		g.found = true
		n++
		switch {
		case has(o, "q"):
			return nil
		case has(o, "l"), has(o, "L"):
			if has(o, "l") {
				return put(w, name)
			}
			return nil
		case has(o, "c"):
			continue
		case binary:
			return put(w, "Binary file ", name, " matches")
		case has(o, "o"):
			if has(o, "v") {
				continue
			}
			for _, m := range g.re.FindAllString(l, -1) {
				if m != "" {
					var b strings.Builder
					g.paint(&b, "1;31", m)
					if err := out(":", i, b.String()); err != nil {
						return err
					}
				}
			}
			continue
		}
		if g.before+g.after > 0 && g.printed && i-len(before) > last+1 {
			if err := put(w, "--"); err != nil {
				return err
			}
		}
		for j, c := range before {
			if err := out("-", i-len(before)+j, c); err != nil {
				return err
			}
		}
		if g.color && !has(o, "v") {
			l = g.re.ReplaceAllStringFunc(l, func(m string) string {
				if m == "" {
					return ""
				}
				return "\x1b[1;31m" + m + "\x1b[0m"
			})
		}
		if err := out(":", i, l); err != nil {
			return err
		}
		before, after, last, g.printed = nil, g.after, i, true
	}
	switch {
	case has(o, "L") && n == 0:
		return put(w, name)
	case has(o, "c") && !has(o, "q") && !has(o, "l") && !has(o, "L"):
		if g.names {
			return put(w, name, ":", strconv.Itoa(n))
		}
		return put(w, strconv.Itoa(n))
	}
	return nil
}

func (g *grepper) paint(b *strings.Builder, color, s string) {
	if g.color {
		s = "\x1b[" + color + "m" + s + "\x1b[0m"
	}
	b.WriteString(s)
}

// sizeArg reads a count of lines or bytes: 5, 2k, 1M.
func sizeArg(s string) (int, error) {
	mult := 1
	if i := strings.IndexAny(s, "bkKMG"); i > 0 {
		mult = map[string]int{"b": 512, "kB": 1000, "k": 1 << 10, "K": 1 << 10, "MB": 1e6, "M": 1 << 20, "GB": 1e9, "G": 1 << 30}[s[i:]]
		if mult == 0 {
			return 0, fmt.Errorf("invalid number %q", s)
		}
		s = s[:i]
	}
	n, err := strconv.Atoi(s)
	if err != nil {
		return 0, fmt.Errorf("invalid number %q", s)
	}
	return n * mult, nil
}

// headTail reads the options that head and tail share. name prints the
// "==> file <==" of several files.
func headTail(hc interp.HandlerContext, name, spec string, args []string) (o map[string]string, files []string, n int, title func(file string) error, err error) {
	o, files, err = opts(name, args, spec, map[string]string{
		"lines": "n", "bytes": "c", "quiet": "q", "silent": "q", "verbose": "v", "follow": "f", "retry": "F",
	})
	if err != nil {
		return o, files, 0, nil, fail(hc, 2, "%v", err)
	}
	n = 10
	for _, k := range []string{"n", "c", "#"} {
		if v, ok := o[k]; ok {
			if n, err = sizeArg(v); err != nil {
				return o, files, 0, nil, fail(hc, 1, "%s: %v", name, err)
			}
		}
	}
	first := true
	return o, files, n, func(file string) error {
		if !has(o, "v") && (len(files) < 2 || has(o, "q")) {
			return nil
		}
		if file == "-" {
			file = "standard input"
		}
		start := "\n==> "
		if first {
			start, first = "==> ", false
		}
		return put(hc.Stdout, start, file, " <==")
	}, nil
}

// ended: the end of a file is no error.
func ended(err error) error {
	if err == io.EOF {
		return nil
	}
	return err
}

func head(_ context.Context, hc interp.HandlerContext, args []string, _ interp.ExecHandlerFunc) error {
	o, args, n, title, err := headTail(hc, "head", "n:c:qv#", args)
	if err != nil {
		return err
	}
	return inputs(hc, "head", args, func(file string, r io.Reader) error {
		if err := title(file); err != nil {
			return err
		}
		if has(o, "c") {
			if n < 0 { // all but the last
				b, _ := io.ReadAll(r)
				r = bytes.NewReader(b[:max(len(b)+n, 0)])
			} else {
				r = io.LimitReader(r, int64(n))
			}
			_, err := io.Copy(hc.Stdout, r)
			return err
		}
		br := bufio.NewReader(r)
		var held []string
		for i := 0; n < 0 || i < n; i++ {
			l, err := br.ReadString('\n')
			if l == "" {
				return ended(err)
			}
			if n < 0 {
				if held = append(held, l); len(held) <= -n {
					continue
				}
				l, held = held[0], held[1:]
			}
			if _, err := io.WriteString(hc.Stdout, l); err != nil {
				return err
			}
		}
		return nil
	})
}

func tail(ctx context.Context, hc interp.HandlerContext, args []string, _ interp.ExecHandlerFunc) error {
	o, args, n, title, err := headTail(hc, "tail", "n:c:qvfFs:#", args)
	if err != nil {
		return err
	}
	from := strings.HasPrefix(o["n"]+o["c"], "+")
	if n < 0 {
		n = -n
	}
	ends := map[string]int64{} // of the files, for -f
	err = inputs(hc, "tail", args, func(file string, r io.Reader) error {
		if err := title(file); err != nil {
			return err
		}
		if from && !has(o, "f") && !has(o, "F") { // as it comes
			if has(o, "c") {
				io.CopyN(io.Discard, r, int64(max(n-1, 0)))
				_, err := io.Copy(hc.Stdout, r)
				return err
			}
			br := bufio.NewReader(r)
			for i := 1; i < n; i++ {
				if l, err := br.ReadString('\n'); l == "" {
					return ended(err)
				}
			}
			_, err := io.Copy(hc.Stdout, br)
			return err
		}
		b, _ := io.ReadAll(r)
		ends[file] = int64(len(b))
		switch {
		case has(o, "c") && from:
			b = b[min(max(n-1, 0), len(b)):]
		case has(o, "c"):
			b = b[max(len(b)-n, 0):]
		case from:
			for i := 1; i < n && len(b) > 0; i++ {
				_, b, _ = bytes.Cut(b, []byte("\n"))
			}
		default:
			i := len(bytes.TrimSuffix(b, []byte("\n")))
			for k := 0; k < n && i >= 0; k++ {
				i = bytes.LastIndexByte(b[:i], '\n')
			}
			if n == 0 {
				i = len(b) - 1
			}
			b = b[i+1:]
		}
		_, err := hc.Stdout.Write(b)
		return err
	})
	if !has(o, "f") && !has(o, "F") || ctx.Err() != nil || len(ends) == 0 {
		return err
	}
	delete(ends, "-")
	last := ""
	if len(args) > 0 {
		last = args[len(args)-1]
	}
	for len(ends) > 0 {
		select {
		case <-time.After(500 * time.Millisecond):
		case <-ctx.Done():
			return interp.ExitStatus(130)
		}
		for _, file := range args {
			end, ok := ends[file]
			fi, err := os.Stat(abs(hc, file))
			if !ok || err != nil || fi.Size() == end {
				continue
			}
			if fi.Size() < end {
				fmt.Fprintf(hc.Stderr, "tail: %s: file truncated\n", file)
				end = 0
			}
			f, err := os.Open(abs(hc, file))
			if err != nil {
				continue
			}
			f.Seek(end, io.SeekStart)
			if file != last {
				title(file)
				last = file
			}
			c, err := io.Copy(hc.Stdout, f)
			f.Close()
			ends[file] = end + c
			if err != nil {
				return interp.ExitStatus(141)
			}
		}
	}
	return err
}

// sortKey is a -k of sort, or the options without one.
type sortKey struct {
	field, char       int // from 1
	endField, endChar int // 0: the end of the line, the end of the field
	flags             string
}

func parseSortKey(s, global string) (sortKey, error) {
	bad := fmt.Errorf("sort: invalid key %q", s)
	k := sortKey{char: 1}
	pos := func(s string) (field, char int, flags string, err error) {
		i := strings.IndexFunc(s, func(c rune) bool { return c != '.' && !unicode.IsDigit(c) })
		if i < 0 {
			i = len(s)
		}
		f, c, hasChar := strings.Cut(s[:i], ".")
		if field, err = strconv.Atoi(f); err != nil {
			return 0, 0, "", bad
		}
		if hasChar {
			if char, err = strconv.Atoi(c); err != nil {
				return 0, 0, "", bad
			}
		}
		if strings.Trim(s[i:], "bdfghinrMRV") != "" {
			return 0, 0, "", bad
		}
		return field, char, s[i:], nil
	}
	start, end, hasEnd := strings.Cut(s, ",")
	field, char, flags, err := pos(start)
	if err != nil || field < 1 {
		return k, bad
	}
	k.field, k.char, k.flags = field, max(char, 1), flags
	if hasEnd {
		if k.endField, k.endChar, flags, err = pos(end); err != nil || k.endField < 1 {
			return k, bad
		}
		k.flags += flags
	}
	if k.flags == "" {
		k.flags = global
	}
	return k, nil
}

// of cuts the key out of a line. Without a separator, a field starts with the
// blanks in front of it.
func (k sortKey) of(l, sep string) string {
	if k.field > 0 {
		var ends []int // of the fields
		if sep != "" {
			for i := 0; ; {
				j := strings.Index(l[i:], sep)
				if j < 0 {
					break
				}
				ends = append(ends, i+j)
				i += j + len(sep)
			}
		} else {
			blank := true
			for i, c := range l {
				if b := c == ' ' || c == '\t'; b && !blank {
					ends = append(ends, i)
					blank = true
				} else if !b {
					blank = false
				}
			}
		}
		ends = append(ends, len(l))
		begin := func(field int) int {
			if field > len(ends) {
				return len(l)
			}
			if field == 1 {
				return 0
			}
			return min(ends[field-2]+len(sep), len(l))
		}
		skip := func(i int) int {
			if strings.Contains(k.flags, "b") {
				i += len(l[i:]) - len(strings.TrimLeft(l[i:], " \t"))
			}
			return i
		}
		from, to := min(skip(begin(k.field))+k.char-1, len(l)), len(l)
		if k.endField > 0 {
			if k.endChar > 0 {
				to = min(skip(begin(k.endField))+k.endChar, len(l))
			} else if k.endField <= len(ends) {
				to = ends[k.endField-1]
			}
		}
		l = l[from:max(from, to)]
	}
	if strings.Contains(k.flags, "b") {
		l = strings.TrimLeft(l, " \t")
	}
	if strings.Contains(k.flags, "f") {
		l = strings.ToUpper(l)
	}
	return l
}

func (k sortKey) compare(a, b string) int {
	c := 0
	switch {
	case strings.Contains(k.flags, "n"):
		x, _ := leadingNumber(a)
		y, _ := leadingNumber(b)
		c = cmp.Compare(x, y)
	case strings.Contains(k.flags, "g"):
		c = cmp.Compare(floatNumber(a), floatNumber(b))
	case strings.Contains(k.flags, "h"):
		c = cmp.Compare(humanNumber(a), humanNumber(b))
	case strings.Contains(k.flags, "V"):
		c = compareVersions(a, b)
	case strings.Contains(k.flags, "M"):
		c = cmp.Compare(month(a), month(b))
	default:
		c = strings.Compare(a, b)
	}
	if strings.Contains(k.flags, "r") {
		return -c
	}
	return c
}

// leadingNumber reads the number at the begin of s, 0 without one, and
// returns what follows it.
func leadingNumber(s string) (float64, string) {
	s = strings.TrimLeft(s, " \t")
	i := 0
	if strings.HasPrefix(s, "-") {
		i++
	}
	dot := false
	for ; i < len(s) && (s[i] >= '0' && s[i] <= '9' || s[i] == '.' && !dot); i++ {
		dot = dot || s[i] == '.'
	}
	f, _ := strconv.ParseFloat(strings.TrimSuffix(s[:i], "."), 64)
	return f, s[i:]
}

var floatPrefix = regexp.MustCompile(`^\s*[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?`)

// floatNumber also reads 1e3. Without a number it is smaller than all others.
func floatNumber(s string) float64 {
	f, err := strconv.ParseFloat(strings.TrimSpace(floatPrefix.FindString(s)), 64)
	if err != nil {
		return math.Inf(-1)
	}
	return f
}

// humanNumber is the value of 10K or 2Gi.
func humanNumber(s string) float64 {
	f, unit := leadingNumber(s)
	if unit != "" {
		if i := strings.IndexByte("KMGTPEZY", strings.ToUpper(unit[:1])[0]); i >= 0 {
			f *= math.Pow(1024, float64(i+1))
		}
	}
	return f
}

func month(s string) int {
	s = strings.TrimLeft(s, " \t")
	if len(s) < 3 {
		return 0
	}
	return strings.Index("  JANFEBMARAPRMAYJUNJULAUGSEPOCTNOVDEC", strings.ToUpper(s[:3])) + 1
}

// compareVersions compares runs of digits as numbers: v1.9 < v1.10.
func compareVersions(a, b string) int {
	digits := func(s string) (string, string) {
		i := strings.IndexFunc(s, func(c rune) bool { return c < '0' || c > '9' })
		if i < 0 {
			i = len(s)
		}
		return strings.TrimLeft(s[:i], "0"), s[i:]
	}
	for a != "" && b != "" {
		if a[0] >= '0' && a[0] <= '9' && b[0] >= '0' && b[0] <= '9' {
			var x, y string
			x, a = digits(a)
			y, b = digits(b)
			if c := cmp.Or(cmp.Compare(len(x), len(y)), strings.Compare(x, y)); c != 0 {
				return c
			}
			continue
		}
		if a[0] != b[0] {
			return cmp.Compare(a[0], b[0])
		}
		a, b = a[1:], b[1:]
	}
	return cmp.Compare(len(a), len(b))
}

func sortCmd(_ context.Context, hc interp.HandlerContext, args []string, _ interp.ExecHandlerFunc) error {
	o, args, err := opts("sort", args, "rnuhVfbgMsczk::t:o:", map[string]string{
		"reverse": "r", "numeric-sort": "n", "general-numeric-sort": "g", "human-numeric-sort": "h", "version-sort": "V",
		"month-sort": "M", "ignore-case": "f", "ignore-leading-blanks": "b", "unique": "u", "stable": "s", "key": "k",
		"field-separator": "t", "output": "o", "check": "c",
	})
	if err != nil {
		return fail(hc, 2, "%v", err)
	}
	global := ""
	for _, f := range "rnhVfbgM" {
		if has(o, string(f)) {
			global += string(f)
		}
	}
	sep := o["t"]
	if sep == `\0` {
		sep = "\x00"
	}
	keys := []sortKey{{flags: global}}
	if v, ok := o["k"]; ok {
		keys = nil
		for _, s := range strings.Split(v, "\n") {
			k, err := parseSortKey(s, global)
			if err != nil {
				return fail(hc, 2, "%v", err)
			}
			keys = append(keys, k)
		}
	}
	var all []string
	err = inputs(hc, "sort", args, func(_ string, r io.Reader) error { all = append(all, lines(r)...); return nil })
	byKeys := func(a, b string) int {
		for _, k := range keys {
			if c := k.compare(k.of(a, sep), k.of(b, sep)); c != 0 {
				return c
			}
		}
		return 0
	}
	compare := func(a, b string) int {
		c := byKeys(a, b)
		if c == 0 && !has(o, "s") && !has(o, "u") {
			if c = strings.Compare(a, b); has(o, "r") {
				c = -c
			}
		}
		return c
	}
	if has(o, "c") {
		for i := 1; i < len(all); i++ {
			if compare(all[i-1], all[i]) > 0 {
				return fail(hc, 1, "sort: -:%d: disorder: %s", i+1, all[i])
			}
		}
		return err
	}
	slices.SortStableFunc(all, compare)
	if has(o, "u") {
		all = slices.CompactFunc(all, func(a, b string) bool { return byKeys(a, b) == 0 })
	}
	var out strings.Builder
	for _, l := range all {
		out.WriteString(l + "\n")
	}
	if f, ok := o["o"]; ok {
		if err := os.WriteFile(abs(hc, f), []byte(out.String()), 0o644); err != nil {
			return fail(hc, 2, "sort: %s: %v", f, unwrap(err))
		}
		return err
	}
	if _, werr := io.WriteString(hc.Stdout, out.String()); werr != nil {
		return interp.ExitStatus(141)
	}
	return err
}

var trClasses = map[string]func(rune) bool{
	"alpha": unicode.IsLetter, "digit": func(c rune) bool { return c >= '0' && c <= '9' }, "upper": unicode.IsUpper, "lower": unicode.IsLower,
	"alnum": func(c rune) bool { return unicode.IsLetter(c) || unicode.IsDigit(c) },
	"space": unicode.IsSpace, "blank": func(c rune) bool { return c == ' ' || c == '\t' }, "punct": func(c rune) bool { return unicode.IsPunct(c) || unicode.IsSymbol(c) },
	"cntrl": unicode.IsControl, "print": unicode.IsPrint, "graph": unicode.IsGraphic,
	"xdigit": func(c rune) bool { return c < 0x80 && strings.ContainsRune("0123456789abcdefABCDEF", c) },
}

// trSet reads a set of tr: characters, a-z, [:alpha:] and escapes. A class is
// listed for ASCII, class says which one it is, for [:upper:] to [:lower:].
func trSet(s string) (set []rune, class string, err error) {
	r := []rune(s)
	next := func(i int) (rune, int) {
		if r[i] != '\\' || i+1 == len(r) {
			return r[i], i + 1
		}
		if c := strings.IndexRune(`abfnrtv\`, r[i+1]); c >= 0 {
			return rune("\a\b\f\n\r\t\v\\"[c]), i + 2
		}
		v, j := rune(0), i+1
		for ; j < len(r) && j < i+4 && r[j] >= '0' && r[j] <= '7'; j++ {
			v = v*8 + r[j] - '0'
		}
		if j > i+1 {
			return v, j
		}
		return r[i+1], i + 2
	}
	for i := 0; i < len(r); {
		if rest := string(r[i:]); strings.HasPrefix(rest, "[:") {
			if name, _, ok := strings.Cut(rest[2:], ":]"); ok {
				in := trClasses[name]
				if in == nil {
					return nil, "", fmt.Errorf("tr: invalid character class '%s'", name)
				}
				for c := rune(0); c < 0x80; c++ {
					if in(c) {
						set = append(set, c)
					}
				}
				class = name
				i += len([]rune(name)) + 4
				continue
			}
		}
		c, j := next(i)
		if i = j; i+1 < len(r) && r[i] == '-' {
			end, k := next(i + 1)
			if end < c {
				return nil, "", fmt.Errorf("tr: range-endpoints of '%c-%c' are in reverse collating sequence order", c, end)
			}
			for ; c <= end; c++ {
				set = append(set, c)
			}
			i = k
			continue
		}
		set = append(set, c)
	}
	return set, class, nil
}

func tr(_ context.Context, hc interp.HandlerContext, args []string, _ interp.ExecHandlerFunc) error {
	o, args, err := opts("tr", args, "dscCt", map[string]string{"delete": "d", "squeeze-repeats": "s", "complement": "c", "truncate-set1": "t"})
	if err != nil {
		return fail(hc, 2, "%v", err)
	}
	del, squeeze, not := has(o, "d"), has(o, "s"), has(o, "c") || has(o, "C")
	if want := 2; len(args) != want && !(len(args) == 1 && (del != squeeze)) || len(args) == 2 && del && !squeeze {
		return fail(hc, 2, "usage: tr [-c] set1 set2, tr -d set1, tr -s set1 [set2]")
	}
	from, fromClass, err := trSet(args[0])
	if err != nil {
		return fail(hc, 1, "%v", err)
	}
	var to []rune
	toClass := ""
	if len(args) == 2 {
		if to, toClass, err = trSet(args[1]); err != nil {
			return fail(hc, 1, "%v", err)
		}
	}
	index := func(c rune) int {
		i := slices.Index(from, c)
		if i < 0 && fromClass != "" && c >= 0x80 && trClasses[fromClass](c) {
			i = len(from)
		}
		if not {
			if i >= 0 {
				return -1
			}
			return len(from)
		}
		return i
	}
	translate := len(to) > 0 && !del
	squeezed := func(c rune) bool { return index(c) >= 0 }
	if len(to) > 0 {
		squeezed = func(c rune) bool { return slices.Contains(to, c) }
	}
	last := rune(-1)
	in := bufio.NewReader(stdinOf(hc))
	var out []byte
	for {
		c, n, err := in.ReadRune()
		if err != nil {
			break
		}
		raw := c == unicode.ReplacementChar && n == 1 // no UTF-8: keep the byte
		if raw {
			in.UnreadRune()
			b, _ := in.ReadByte()
			out = append(out, b)
			last = -1
		} else {
			i := index(c)
			if i >= 0 && del {
				continue
			}
			if i >= 0 && translate {
				switch {
				case fromClass == "lower" && toClass == "upper":
					c = unicode.ToUpper(c)
				case fromClass == "upper" && toClass == "lower":
					c = unicode.ToLower(c)
				default:
					c = to[min(i, len(to)-1)]
				}
			}
			if !squeeze || c != last || !squeezed(c) {
				out = append(out, string(c)...)
			}
			last = c
		}
		if in.Buffered() == 0 || len(out) > 32<<10 {
			if _, err := hc.Stdout.Write(out); err != nil {
				return interp.ExitStatus(141)
			}
			out = out[:0]
		}
	}
	hc.Stdout.Write(out)
	return nil
}
