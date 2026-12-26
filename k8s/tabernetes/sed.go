package main

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"regexp"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"

	"mvdan.cc/sh/v3/interp"
)

// sed is the stream editor with the commands and options of GNU sed, except e,
// F, l, v, W and z. Regular expressions: posixre.go.

const sedUsage = "usage: sed [-nEsz] [-i[suffix]] [-e script] [-f file] [script] [file...]"

type sedAddr struct {
	kind byte // n: line number, $: last line, r: regular expression, ~: step, +: lines after the first address
	n    int
	step int
	re   *regexp.Regexp // nil: the last one used
}

type sedPart struct {
	text  string
	group int  // of the match, -1: text
	fold  byte // L U l u E: change of case from here on
}

type sedCmd struct {
	a, b   *sedAddr
	not    bool
	name   byte
	text   string // of a i c, file of r w and s///w, label of : b t T
	re     *regexp.Regexp
	repl   []sedPart
	global bool
	print  bool
	nth    int
	out    io.Writer // file of w, nil: stdout
	y      map[rune]rune
	target int // command to go on with: of b t T, and of { when it does not match
	code   int // of q Q

	inRange bool
	end     int // last line of the range, 0: the address decides
}

type sed struct {
	hc       interp.HandlerContext
	extended bool
	quiet    bool
	sep      byte // end of a line
	cmds     []*sedCmd
	files    map[string]*os.File // of w

	in      *sedInput
	out     io.Writer
	line    int
	last    *regexp.Regexp
	pattern string
	hold    string
	partial bool     // the last line of the input has no end
	owed    bool     // the last line of the output neither: more output adds it
	after   []string // text of a and r, for the end of the cycle
	subst   bool     // s did something, for t
	quit    bool
}

func sedCmdline(_ context.Context, hc interp.HandlerContext, args []string, _ interp.ExecHandlerFunc) error {
	s := &sed{hc: hc, sep: '\n', files: map[string]*os.File{}}
	defer func() {
		for _, f := range s.files {
			f.Close()
		}
	}()
	var script []string
	var files []string
	inPlace, separate, suffix := false, false, ""
	for i := 0; i < len(args); i++ {
		a := args[i]
		value := func(attached string) (string, error) {
			if attached != "" {
				return attached, nil
			}
			if i++; i == len(args) {
				return "", errors.New(sedUsage)
			}
			return args[i], nil
		}
		add := func(v string, err error) error {
			script = append(script, v)
			return err
		}
		addFile := func(name string, err error) error {
			if err != nil {
				return err
			}
			r, err := os.ReadFile(abs(hc, name))
			if err != nil {
				return fmt.Errorf("sed: %s: %w", name, unwrap(err))
			}
			return add(strings.TrimSuffix(string(r), "\n"), nil)
		}
		var err error
		long, v, _ := strings.Cut(a, "=")
		switch {
		case a == "--":
			files = append(files, args[i+1:]...)
			i = len(args)
		case a == "-" || !strings.HasPrefix(a, "-"):
			files = append(files, a)
		case long == "--expression":
			err = add(value(v))
		case long == "--file":
			err = addFile(value(v))
		case long == "--in-place":
			inPlace, suffix = true, v
		case a == "--quiet" || a == "--silent":
			s.quiet = true
		case a == "--regexp-extended":
			s.extended = true
		case a == "--separate":
			separate = true
		case a == "--null-data":
			s.sep = 0
		case a == "--unbuffered" || a == "--posix":
		case strings.HasPrefix(a, "--"):
			err = fmt.Errorf("sed: unknown option %s\n%s", a, sedUsage)
		default:
		flags:
			for j := 1; j < len(a); j++ {
				switch a[j] {
				case 'n':
					s.quiet = true
				case 'E', 'r':
					s.extended = true
				case 's':
					separate = true
				case 'z':
					s.sep = 0
				case 'u':
				case 'i':
					inPlace, suffix = true, a[j+1:]
					break flags
				case 'e':
					err = add(value(a[j+1:]))
					break flags
				case 'f':
					err = addFile(value(a[j+1:]))
					break flags
				default:
					err = fmt.Errorf("sed: unknown option -%c\n%s", a[j], sedUsage)
					break flags
				}
			}
		}
		if err != nil {
			return fail(hc, 1, "%v", err)
		}
	}
	if script == nil {
		if len(files) == 0 {
			return fail(hc, 1, sedUsage)
		}
		script, files = files[:1], files[1:]
	}
	if err := s.parse(strings.Join(script, "\n")); err != nil {
		return fail(hc, 1, "sed: %v", err)
	}
	if len(files) == 0 {
		if inPlace {
			return fail(hc, 1, "sed: no input files")
		}
		files = []string{"-"}
	}

	if !inPlace && !separate {
		return s.run(hc.Stdout, files)
	}
	code := 0
	for _, f := range files {
		var err error
		if !inPlace {
			err = s.run(hc.Stdout, []string{f})
		} else {
			var buf bytes.Buffer
			err = s.run(&buf, []string{f})
			if s.in.opened {
				if err := s.replace(f, suffix, buf.Bytes()); err != nil {
					return fail(hc, 4, "sed: %s: %v", f, unwrap(err))
				}
			}
		}
		if st, ok := errors.AsType[interp.ExitStatus](err); ok {
			code = int(st)
		} else if err != nil {
			return err
		}
		if s.quit {
			break
		}
	}
	return exitCode(code)
}

// replace writes the edited file back, for -i.
func (s *sed) replace(name, suffix string, b []byte) error {
	p := abs(s.hc, name)
	if suffix != "" {
		old, err := os.ReadFile(p)
		if err != nil {
			return err
		}
		backup := p + suffix
		if strings.Contains(suffix, "*") {
			dir, base := p[:strings.LastIndexByte(p, '/')+1], p[strings.LastIndexByte(p, '/')+1:]
			backup = abs(s.hc, dir+strings.ReplaceAll(suffix, "*", base))
		}
		if err := os.WriteFile(backup, old, 0o644); err != nil {
			return err
		}
	}
	return os.WriteFile(p, b, 0o644)
}

// ---- running ----

// sedInput reads the lines of the input files as one stream.
type sedInput struct {
	s      *sed
	files  []string // still to open
	f      *os.File
	r      *bufio.Reader
	opened bool
	failed bool
}

// open goes to the next file and tells whether there is one.
func (in *sedInput) open() bool {
	for len(in.files) > 0 {
		name := in.files[0]
		in.files = in.files[1:]
		var r io.Reader = in.s.hc.Stdin
		if name != "-" {
			f, err := os.Open(abs(in.s.hc, name))
			if err != nil {
				fmt.Fprintf(in.s.hc.Stderr, "sed: can't read %s: %v\n", name, unwrap(err))
				in.failed = true
				continue
			}
			in.f, r = f, f
		}
		if r == nil {
			continue
		}
		in.r, in.opened = bufio.NewReader(r), true
		return true
	}
	return false
}

func (in *sedInput) close() {
	if in.f != nil {
		in.f.Close()
	}
	in.f, in.r = nil, nil
}

// next returns the next line and whether its end was there.
func (in *sedInput) next() (line string, whole, ok bool) {
	for in.r != nil || in.open() {
		l, err := in.r.ReadString(in.s.sep)
		if err != nil {
			in.close()
			if l == "" {
				continue
			}
			return l, false, true
		}
		return l[:len(l)-1], true, true
	}
	return "", false, false
}

// atEnd tells whether no line follows. It has to read for that, so only the
// commands that must know ask.
func (in *sedInput) atEnd() bool {
	for in.r != nil || in.open() {
		if _, err := in.r.Peek(1); err == nil {
			return false
		}
		in.close()
	}
	return true
}

func (s *sed) run(out io.Writer, files []string) error {
	s.in, s.out, s.line, s.quit, s.owed = &sedInput{s: s, files: files}, out, 0, false, false
	defer s.in.close()
	for _, c := range s.cmds {
		// 0,/re/ is a range from the start on
		c.inRange, c.end = c.b != nil && c.a.kind == 'n' && c.a.n == 0, 0
	}
	code := 0
	keep := false // D goes on with the rest of the pattern space
	for !s.quit {
		if !keep && !s.read(false) {
			break
		}
		s.subst = false
		var buf bytes.Buffer
		s.out = &buf
		code, keep = s.cycle()
		s.flushAfter()
		if _, err := out.Write(buf.Bytes()); err != nil {
			return interp.ExitStatus(1) // like SIGPIPE
		}
	}
	if code == 0 && s.in.failed {
		code = 2
	}
	return exitCode(code)
}

// read puts the next line into the pattern space, or behind it.
func (s *sed) read(add bool) bool {
	l, whole, ok := s.in.next()
	if !ok {
		return false
	}
	s.flushAfter()
	s.line++
	s.partial = !whole
	if add {
		s.pattern += string(s.sep) + l
	} else {
		s.pattern = l
	}
	return true
}

func (s *sed) flushAfter() {
	for _, t := range s.after {
		s.emit(t, true)
	}
	s.after = nil
}

// emit prints text. raw text brings its own line end.
func (s *sed) emit(text string, raw bool) {
	s.emitTo(s.out, text, raw)
}

func (s *sed) emitTo(w io.Writer, text string, raw bool) {
	if w == s.out && s.owed {
		text, s.owed = string(s.sep)+text, false
	}
	if !raw {
		if s.partial {
			s.owed = w == s.out
		} else {
			text += string(s.sep)
		}
	}
	io.WriteString(w, text)
}

// cycle runs the script for the pattern space. again: the next cycle keeps it.
func (s *sed) cycle() (code int, again bool) {
	autoprint := func() {
		if !s.quiet {
			s.emit(s.pattern, false)
		}
	}
	for pc := 0; pc < len(s.cmds); {
		c := s.cmds[pc]
		pc++
		if s.selects(c) == c.not {
			if c.name == '{' {
				pc = c.target
			}
			continue
		}
		switch c.name {
		case '=':
			s.emit(strconv.Itoa(s.line)+"\n", true)
		case 'a':
			s.after = append(s.after, c.text)
		case 'i':
			s.emit(c.text, true)
		case 'c':
			if c.b == nil || !c.inRange || c.not {
				s.emit(c.text, true)
			}
			return 0, false
		case 'd':
			return 0, false
		case 'D':
			_, rest, more := strings.Cut(s.pattern, "\n")
			if more {
				s.pattern = rest
			}
			return 0, more
		case 'g':
			s.pattern = s.hold
		case 'G':
			s.pattern += "\n" + s.hold
		case 'h':
			s.hold = s.pattern
		case 'H':
			s.hold += "\n" + s.pattern
		case 'x':
			s.pattern, s.hold = s.hold, s.pattern
		case 'l':
			s.emit(sedVisible(s.pattern), true)
		case 'n', 'N':
			if s.in.atEnd() {
				autoprint()
				s.quit = true
				return 0, false
			}
			if c.name == 'n' {
				autoprint()
			}
			s.read(c.name == 'N')
		case 'p':
			s.emit(s.pattern, false)
		case 'P':
			l, _, _ := strings.Cut(s.pattern, "\n")
			s.emit(l+"\n", true)
		case 'q':
			autoprint()
			fallthrough
		case 'Q':
			s.quit = true
			return c.code, false
		case 'r':
			if b, err := os.ReadFile(abs(s.hc, c.text)); err == nil {
				s.after = append(s.after, string(b))
			}
		case 's':
			if s.substitute(c) {
				s.subst = true
				if c.print {
					s.emit(s.pattern, false)
				}
				if c.text != "" {
					s.emitTo(s.writer(c), s.pattern, false)
				}
			}
		case 'b':
			pc = c.target
		case 't', 'T':
			if s.subst == (c.name == 't') {
				pc = c.target
			}
			s.subst = false
		case 'w':
			s.emitTo(s.writer(c), s.pattern, false)
		case 'y':
			s.pattern = strings.Map(func(r rune) rune {
				if to, ok := c.y[r]; ok {
					return to
				}
				return r
			}, s.pattern)
		}
	}
	autoprint()
	return 0, false
}

// writer is the output of w. /dev/stdout is the one of the cycle.
func (s *sed) writer(c *sedCmd) io.Writer {
	if c.out == nil {
		return s.out
	}
	return c.out
}

func (s *sed) matches(re *regexp.Regexp) bool {
	if re != nil {
		s.last = re
	}
	return s.last != nil && s.last.MatchString(s.pattern)
}

func (s *sed) at(a *sedAddr) bool {
	switch a.kind {
	case '$':
		return s.in.atEnd()
	case 'r':
		return s.matches(a.re)
	case '~':
		return a.step > 0 && s.line >= a.n && (s.line-a.n)%a.step == 0 || s.line == a.n
	}
	return s.line == a.n
}

// selects tells whether the addresses of c select the line.
func (s *sed) selects(c *sedCmd) bool {
	if c.a == nil {
		return true
	}
	if c.b == nil {
		return s.at(c.a)
	}
	if !c.inRange {
		if !s.at(c.a) {
			return false
		}
		switch c.b.kind {
		case 'n':
			c.end = c.b.n
		case '+':
			c.end = s.line + c.b.n
		case '~': // up to the next multiple
			c.end = s.line
			if c.b.n > 0 {
				c.end = (s.line + c.b.n - 1) / c.b.n * c.b.n
			}
		default:
			c.inRange = c.b.kind == 'r' || !s.in.atEnd()
			return true
		}
		c.inRange = c.end > s.line
		return true
	}
	switch c.b.kind {
	case '$':
		c.inRange = !s.in.atEnd()
	case 'r':
		c.inRange = !s.matches(c.b.re)
	default:
		c.inRange = s.line < c.end
		return s.line <= c.end
	}
	return true
}

func (s *sed) substitute(c *sedCmd) bool {
	if c.re != nil {
		s.last = c.re
	}
	if s.last == nil {
		return false
	}
	n := -1
	if !c.global {
		n = max(c.nth, 1)
	}
	var out strings.Builder
	end, done := 0, false
	for i, m := range s.last.FindAllStringSubmatchIndex(s.pattern, n) {
		if i+1 < c.nth {
			continue
		}
		done = true
		out.WriteString(s.pattern[end:m[0]])
		s.expand(&out, c.repl, m)
		end = m[1]
	}
	if !done {
		return false
	}
	out.WriteString(s.pattern[end:])
	s.pattern = out.String()
	return true
}

// expand writes the replacement of one match.
func (s *sed) expand(out *strings.Builder, parts []sedPart, m []int) {
	var all, one byte // \U or \L until \E, \u or \l for one character
	for _, p := range parts {
		switch p.fold {
		case 'U', 'L':
			all = p.fold
		case 'E':
			all = 0
		case 'u', 'l':
			one = p.fold
		}
		t := p.text
		if p.group >= 0 {
			t = ""
			if i := 2 * p.group; i < len(m) && m[i] >= 0 {
				t = s.pattern[m[i]:m[i+1]]
			}
		}
		if t == "" {
			continue
		}
		switch all {
		case 'U':
			t = strings.ToUpper(t)
		case 'L':
			t = strings.ToLower(t)
		}
		if one != 0 {
			r, n := utf8.DecodeRuneInString(t)
			if one == 'u' {
				r = unicode.ToUpper(r)
			} else {
				r = unicode.ToLower(r)
			}
			t, one = string(r)+t[n:], 0
		}
		out.WriteString(t)
	}
}

// ---- the script ----

type sedParser struct {
	s   *sed
	src string
	pos int
}

func (p *sedParser) errorf(format string, a ...any) error {
	return fmt.Errorf("-e expression #1, char %d: %s", p.pos, fmt.Sprintf(format, a...))
}

func (p *sedParser) peek() byte {
	if p.pos < len(p.src) {
		return p.src[p.pos]
	}
	return 0
}

func (p *sedParser) skip(chars string) {
	for p.pos < len(p.src) && strings.IndexByte(chars, p.src[p.pos]) >= 0 {
		p.pos++
	}
}

func (p *sedParser) number() int {
	start := p.pos
	p.skip("0123456789")
	n, _ := strconv.Atoi(p.src[start:p.pos])
	return n
}

// until reads up to one of the characters, which stays.
func (p *sedParser) until(chars string) string {
	n := strings.IndexAny(p.src[p.pos:], chars)
	if n < 0 {
		n = len(p.src) - p.pos
	}
	t := p.src[p.pos : p.pos+n]
	p.pos += n
	return t
}

func (s *sed) parse(src string) error {
	p := &sedParser{s: s, src: src}
	var open []*sedCmd
	labels := map[string]int{}
	for {
		p.skip(" \t\n;")
		if p.pos == len(p.src) {
			break
		}
		c, err := p.command()
		if err != nil {
			return err
		}
		if c == nil {
			continue
		}
		s.cmds = append(s.cmds, c)
		switch c.name {
		case '{':
			open = append(open, c)
		case '}':
			if len(open) == 0 {
				return p.errorf("unexpected `}'")
			}
			open[len(open)-1].target = len(s.cmds)
			open = open[:len(open)-1]
		case ':':
			labels[c.text] = len(s.cmds)
		}
	}
	if len(open) > 0 {
		return p.errorf("unmatched `{'")
	}
	for _, c := range s.cmds {
		if c.name == 'b' || c.name == 't' || c.name == 'T' {
			c.target = len(s.cmds)
			if c.text != "" {
				to, ok := labels[c.text]
				if !ok {
					return fmt.Errorf("-e expression #1: can't find label for jump to `%s'", c.text)
				}
				c.target = to
			}
		}
	}
	return nil
}

func (p *sedParser) command() (*sedCmd, error) {
	c := &sedCmd{}
	var err error
	if c.a, err = p.address(false); err != nil {
		return nil, err
	}
	p.skip(" \t")
	if c.a != nil && p.peek() == ',' {
		p.pos++
		p.skip(" \t")
		if c.b, err = p.address(true); err != nil {
			return nil, err
		}
		if c.b == nil {
			return nil, p.errorf("unexpected `,'")
		}
	}
	if c.a != nil && c.a.kind == 'n' && c.a.n == 0 && (c.b == nil || c.b.kind != 'r') {
		return nil, p.errorf("invalid usage of line address 0")
	}
	for p.skip(" \t"); p.peek() == '!'; p.skip(" \t") {
		p.pos++
		c.not = true
	}
	if p.pos == len(p.src) {
		return nil, p.errorf("missing command")
	}
	c.name = p.peek()
	p.pos++
	switch c.name {
	case '#':
		if p.pos == 1 && strings.HasPrefix(p.src, "#n\n") {
			p.s.quiet = true
		}
		p.until("\n")
		return nil, nil
	case '{':
		return c, nil
	case ':':
		p.skip(" \t")
		if c.text = p.until(" \t\n;"); c.text == "" {
			return nil, p.errorf("\":\" lacks a label")
		}
		return c, nil
	case '}', '=', 'd', 'D', 'g', 'G', 'h', 'H', 'l', 'n', 'N', 'p', 'P', 'x':
	case 'a', 'i', 'c':
		return c, p.text(c)
	case 'b', 't', 'T':
		p.skip(" \t")
		c.text = p.until(" \t\n;}")
	case 'q', 'Q':
		p.skip(" \t")
		c.code = p.number()
	case 'r', 'w':
		p.skip(" \t")
		if c.text = p.until("\n"); c.text == "" {
			return nil, p.errorf("missing filename in r/R/w/W commands")
		}
		if c.name == 'w' {
			c.out, err = p.s.create(c.text)
		}
		return c, err
	case 's':
		err = p.substitution(c)
	case 'y':
		err = p.transliteration(c)
	default:
		return nil, p.errorf("unknown command: `%c'", c.name)
	}
	if err != nil {
		return nil, err
	}
	p.skip(" \t")
	if p.pos < len(p.src) && strings.IndexByte(";\n}#", p.peek()) < 0 {
		return nil, p.errorf("extra characters after command")
	}
	return c, nil
}

func (p *sedParser) address(second bool) (*sedAddr, error) {
	switch ch := p.peek(); {
	case ch >= '0' && ch <= '9':
		a := &sedAddr{kind: 'n', n: p.number()}
		if p.peek() == '~' && !second {
			p.pos++
			a.kind, a.step = '~', p.number()
		}
		return a, nil
	case ch == '$':
		p.pos++
		return &sedAddr{kind: '$'}, nil
	case second && (ch == '+' || ch == '~'):
		p.pos++
		return &sedAddr{kind: ch, n: p.number()}, nil
	case ch == '/' || ch == '\\':
		if p.pos++; ch == '\\' {
			ch = p.peek()
			p.pos++
		}
		pat, ok := p.delimited(ch, true)
		if !ok {
			return nil, p.errorf("unterminated address regex")
		}
		flags := ""
		for ; strings.IndexByte("IM", p.peek()) >= 0 && p.pos < len(p.src); p.pos++ {
			flags += strings.ToLower(string(p.peek()))
		}
		re, err := p.regexp(pat, flags)
		return &sedAddr{kind: 'r', re: re}, err
	}
	return nil, nil
}

// regexp compiles a regular expression. An empty one is the last one used.
func (p *sedParser) regexp(pat, flags string) (*regexp.Regexp, error) {
	if pat == "" {
		return nil, nil
	}
	re, err := posixRegexp(pat, p.s.extended, "s"+flags)
	if err != nil {
		return nil, p.errorf("%v", err)
	}
	return re, nil
}

// delimited reads up to the next delim. A backslash before delim goes away.
func (p *sedParser) delimited(delim byte, re bool) (string, bool) {
	var b strings.Builder
	for p.pos < len(p.src) {
		ch := p.src[p.pos]
		p.pos++
		switch {
		case ch == delim:
			return b.String(), true
		case ch == '\n' && re:
			return "", false
		case ch == '\\' && p.pos < len(p.src):
			ch = p.src[p.pos]
			p.pos++
			switch {
			case ch == 'n' && re:
				ch = '\n'
			case ch != delim || !re && ch == '&':
				b.WriteByte('\\')
			}
		}
		b.WriteByte(ch)
	}
	return "", false
}

func (p *sedParser) substitution(c *sedCmd) error {
	delim := p.peek()
	p.pos++
	pat, ok := p.delimited(delim, true)
	if !ok {
		return p.errorf("unterminated `s' command")
	}
	repl, ok := p.delimited(delim, false)
	if !ok {
		return p.errorf("unterminated `s' command")
	}
	flags := ""
	for {
		switch ch := p.peek(); {
		case ch == 'g':
			c.global = true
		case ch == 'p':
			c.print = true
		case ch == 'i' || ch == 'I':
			flags += "i"
		case ch == 'm' || ch == 'M':
			flags += "m"
		case ch >= '1' && ch <= '9':
			c.nth = p.number()
			continue
		case ch == 'w':
			p.pos++
			p.skip(" \t")
			c.text = p.until("\n")
			out, err := p.s.create(c.text)
			if err != nil {
				return err
			}
			c.out = out
			continue
		case p.pos == len(p.src) || strings.IndexByte(" \t\n;}#", ch) >= 0:
			re, err := p.regexp(pat, flags)
			if err != nil {
				return err
			}
			c.re = re
			c.repl = replacement(repl)
			for _, r := range c.repl {
				if re != nil && r.group > re.NumSubexp() {
					return p.errorf("invalid reference \\%d on `s' command's RHS", r.group)
				}
			}
			return nil
		default:
			return p.errorf("unknown option to `s'")
		}
		p.pos++
	}
}

// replacement splits the right side of s: text, & and \1, \U and friends.
func replacement(t string) []sedPart {
	var parts []sedPart
	var text strings.Builder
	flush := func() {
		if text.Len() > 0 {
			parts = append(parts, sedPart{text: text.String(), group: -1})
			text.Reset()
		}
	}
	for i := 0; i < len(t); i++ {
		ch := t[i]
		switch {
		case ch == '&':
			flush()
			parts = append(parts, sedPart{group: 0})
		case ch != '\\' || i+1 == len(t):
			text.WriteByte(ch)
		default:
			i++
			switch ch = t[i]; {
			case ch >= '0' && ch <= '9':
				flush()
				parts = append(parts, sedPart{group: int(ch - '0')})
			case strings.IndexByte("LUluE", ch) >= 0:
				flush()
				parts = append(parts, sedPart{group: -1, fold: ch})
			case ch == 'n':
				text.WriteByte('\n')
			case ch == 't':
				text.WriteByte('\t')
			default:
				text.WriteByte(ch)
			}
		}
	}
	flush()
	return parts
}

func (p *sedParser) transliteration(c *sedCmd) error {
	delim := p.peek()
	p.pos++
	from, ok := p.delimited(delim, false)
	to, ok2 := p.delimited(delim, false)
	if !ok || !ok2 {
		return p.errorf("unterminated `y' command")
	}
	plain := strings.NewReplacer(`\\`, `\`, `\n`, "\n", `\t`, "\t")
	a, b := []rune(plain.Replace(from)), []rune(plain.Replace(to))
	if len(a) != len(b) {
		return p.errorf("strings for `y' command are different lengths")
	}
	c.y = map[rune]rune{}
	for i := range a {
		c.y[a[i]] = b[i]
	}
	return nil
}

// text reads the text of a, i and c: "a text", or a backslash and the text on
// the next lines. A backslash at the end of a line continues it.
func (p *sedParser) text(c *sedCmd) error {
	p.skip(" \t")
	if p.peek() == '\\' {
		p.pos++
		rest := p.pos
		if p.skip(" \t"); p.peek() == '\n' {
			p.pos++
		} else {
			p.pos = rest
		}
	}
	if p.pos >= len(p.src) {
		return p.errorf("expected \\ after `a', `c' or `i'")
	}
	var b strings.Builder
	for ; p.pos < len(p.src) && p.src[p.pos] != '\n'; p.pos++ {
		if p.src[p.pos] == '\\' && p.pos+1 < len(p.src) {
			p.pos++
		}
		b.WriteByte(p.src[p.pos])
	}
	c.text = b.String() + "\n"
	return nil
}

// create opens the file of w. Several commands can write to the same one.
func (s *sed) create(name string) (io.Writer, error) {
	switch name {
	case "/dev/stdout":
		return nil, nil
	case "/dev/stderr":
		return s.hc.Stderr, nil
	}
	f := s.files[name]
	if f == nil {
		var err error
		if f, err = os.Create(abs(s.hc, name)); err != nil {
			return nil, fmt.Errorf("couldn't open file %s: %w", name, unwrap(err))
		}
		s.files[name] = f
	}
	return f, nil
}

// sedVisible is the output of the command l: escapes, a $ at the end, and
// lines of at most 70 characters.
func sedVisible(s string) string {
	var out strings.Builder
	width := 0
	for _, b := range []byte(s) {
		e := string(b)
		if i := strings.IndexByte("\\\a\b\f\n\r\t\v", b); i >= 0 {
			e = `\` + `\abfnrtv`[i:i+1]
		} else if b < ' ' || b > '~' {
			e = fmt.Sprintf(`\%03o`, b)
		}
		if width+len(e) > 69 {
			out.WriteString("\\\n")
			width = 0
		}
		out.WriteString(e)
		width += len(e)
	}
	return out.String() + "$\n"
}
