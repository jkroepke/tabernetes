package main

import (
	"context"
	"fmt"
	"io"
	"math/rand/v2"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"

	"mvdan.cc/sh/v3/interp"
)

// The smaller tools of coreutils and util-linux that guides use now and then.

func grepAs(flag string) util {
	return func(ctx context.Context, hc interp.HandlerContext, args []string, exec interp.ExecHandlerFunc) error {
		return grep(ctx, hc, append([]string{flag}, args...), exec)
	}
}

func whoami(_ context.Context, hc interp.HandlerContext, _ []string, _ interp.ExecHandlerFunc) error {
	return put(hc.Stdout, "root")
}

func hostname(ctx context.Context, hc interp.HandlerContext, args []string, exec interp.ExecHandlerFunc) error {
	if len(args) > 0 && !strings.HasPrefix(args[0], "-") {
		return fail(hc, 1, "hostname: you must be root to change the host name")
	}
	return uname(ctx, hc, []string{"-n"}, exec)
}

func yes(ctx context.Context, hc interp.HandlerContext, args []string, _ interp.ExecHandlerFunc) error {
	l := "y"
	if len(args) > 0 {
		l = strings.Join(args, " ")
	}
	block := []byte(strings.Repeat(l+"\n", 1+4096/(len(l)+1)))
	for ctx.Err() == nil {
		if _, err := hc.Stdout.Write(block); err != nil {
			return interp.ExitStatus(141)
		}
	}
	return interp.ExitStatus(130)
}

func paste(_ context.Context, hc interp.HandlerContext, args []string, _ interp.ExecHandlerFunc) error {
	o, args, err := opts("paste", args, "sd:", map[string]string{"serial": "s", "delimiters": "d"})
	if err != nil {
		return fail(hc, 1, "%v", err)
	}
	delims := []rune{'\t'}
	if d, ok := o["d"]; ok {
		if delims, _, err = trSet(d); err != nil {
			return fail(hc, 1, "paste: %v", err)
		}
	}
	join := func(fields []string) string {
		var b strings.Builder
		for i, f := range fields {
			if i > 0 && len(delims) > 0 {
				b.WriteRune(delims[(i-1)%len(delims)])
			}
			b.WriteString(f)
		}
		return b.String()
	}
	var columns [][]string
	err = inputs(hc, "paste", args, func(_ string, r io.Reader) error {
		columns = append(columns, nil)
		// "paste - -" takes the lines of stdin in turns
		for sc := scan(r); sc.Scan(); {
			columns[len(columns)-1] = append(columns[len(columns)-1], sc.Text())
		}
		return nil
	})
	if err != nil {
		return err
	}
	if n := len(args); n > 1 && !slices.ContainsFunc(args, func(a string) bool { return a != "-" }) {
		all := columns[0]
		columns = make([][]string, n)
		for i, l := range all {
			columns[i%n] = append(columns[i%n], l)
		}
	}
	if has(o, "s") {
		for _, c := range columns {
			if err := put(hc.Stdout, join(c)); err != nil {
				return err
			}
		}
		return nil
	}
	for row := 0; ; row++ {
		fields, more := make([]string, len(columns)), false
		for i, c := range columns {
			if row < len(c) {
				fields[i], more = c[row], true
			}
		}
		if !more {
			return nil
		}
		if err := put(hc.Stdout, join(fields)); err != nil {
			return err
		}
	}
}

// column is "column -t", which aligns the fields of its input.
func column(_ context.Context, hc interp.HandlerContext, args []string, _ interp.ExecHandlerFunc) error {
	o, args, err := opts("column", args, "ts:o:", map[string]string{"table": "t", "separator": "s", "output-separator": "o"})
	if err != nil {
		return fail(hc, 1, "%v", err)
	}
	gap, ok := o["o"]
	if !ok {
		gap = "  "
	}
	var rows [][]string
	var widths []int
	err = inputs(hc, "column", args, func(_ string, r io.Reader) error {
		for sc := scan(r); sc.Scan(); {
			l := sc.Text()
			if strings.TrimSpace(l) == "" {
				continue
			}
			fields := []string{l}
			if s, ok := o["s"]; ok {
				fields = strings.Split(l, s)
			} else if has(o, "t") {
				fields = strings.Fields(l)
			}
			for i, f := range fields {
				if i == len(widths) {
					widths = append(widths, 0)
				}
				widths[i] = max(widths[i], utf8.RuneCountInString(f))
			}
			rows = append(rows, fields)
		}
		return nil
	})
	if err != nil {
		return err
	}
	for _, fields := range rows {
		var b strings.Builder
		for i, f := range fields {
			b.WriteString(f)
			if i < len(fields)-1 {
				b.WriteString(strings.Repeat(" ", widths[i]-utf8.RuneCountInString(f)) + gap)
			}
		}
		if err := put(hc.Stdout, b.String()); err != nil {
			return err
		}
	}
	return nil
}

func shuf(_ context.Context, hc interp.HandlerContext, args []string, _ interp.ExecHandlerFunc) error {
	o, args, err := opts("shuf", args, "n:i:er", map[string]string{"head-count": "n", "input-range": "i", "echo": "e", "repeat": "r"})
	if err != nil {
		return fail(hc, 1, "%v", err)
	}
	var l []string
	switch r, ok := o["i"]; {
	case has(o, "e"):
		l = args
	case ok:
		from, to, _ := strings.Cut(r, "-")
		a, err := strconv.Atoi(from)
		b, err2 := strconv.Atoi(to)
		if err != nil || err2 != nil || b < a || b-a > 1e7 {
			return fail(hc, 1, "shuf: invalid input range: '%s'", r)
		}
		for ; a <= b; a++ {
			l = append(l, strconv.Itoa(a))
		}
	default:
		if err := inputs(hc, "shuf", args, func(_ string, r io.Reader) error {
			l = lines(r)
			return nil
		}); err != nil {
			return err
		}
	}
	n := len(l)
	if v, ok := o["n"]; ok {
		if n, err = strconv.Atoi(v); err != nil || n < 0 {
			return fail(hc, 1, "shuf: invalid line count: '%s'", v)
		}
	}
	if has(o, "r") && len(l) > 0 {
		for range n {
			if err := put(hc.Stdout, l[rand.IntN(len(l))]); err != nil {
				return err
			}
		}
		return nil
	}
	rand.Shuffle(len(l), func(i, j int) { l[i], l[j] = l[j], l[i] })
	for _, s := range l[:min(n, len(l))] {
		if err := put(hc.Stdout, s); err != nil {
			return err
		}
	}
	return nil
}

// expr evaluates its arguments: numbers, comparisons, | and &, "text : regexp".
func expr(_ context.Context, hc interp.HandlerContext, args []string, _ interp.ExecHandlerFunc) error {
	e := &exprParser{args: args}
	v := e.binary(0)
	if e.err == nil && len(e.args) > 0 {
		e.err = fmt.Errorf("syntax error: unexpected argument '%s'", e.args[0])
	}
	if e.err != nil {
		return fail(hc, 2, "expr: %v", e.err)
	}
	if err := put(hc.Stdout, v); err != nil {
		return err
	}
	if exprNull(v) {
		return interp.ExitStatus(1)
	}
	return nil
}

func exprNull(v string) bool {
	n, err := strconv.Atoi(v)
	return v == "" || err == nil && n == 0
}

type exprParser struct {
	args []string
	err  error
}

var exprLevels = [][]string{{"|"}, {"&"}, {"<", "<=", "=", "==", "!=", ">=", ">"}, {"+", "-"}, {"*", "/", "%"}, {":"}}

func (e *exprParser) binary(level int) string {
	if level == len(exprLevels) {
		return e.operand()
	}
	left := e.binary(level + 1)
	for e.err == nil && len(e.args) > 0 && slices.Contains(exprLevels[level], e.args[0]) {
		op := e.args[0]
		e.args = e.args[1:]
		right := e.binary(level + 1)
		if e.err == nil {
			left = e.apply(op, left, right)
		}
	}
	return left
}

func (e *exprParser) operand() string {
	if e.err != nil {
		return ""
	}
	if len(e.args) == 0 {
		e.err = fmt.Errorf("syntax error: missing argument")
		return ""
	}
	a := e.args[0]
	e.args = e.args[1:]
	switch {
	case a == "(":
		v := e.binary(0)
		if e.err == nil && (len(e.args) == 0 || e.args[0] != ")") {
			e.err = fmt.Errorf("syntax error: expecting ')'")
		}
		if e.err == nil {
			e.args = e.args[1:]
		}
		return v
	case a == "length" && len(e.args) > 0:
		return strconv.Itoa(utf8.RuneCountInString(e.operand()))
	case a == "match" && len(e.args) > 1:
		s := e.operand()
		return e.apply(":", s, e.operand())
	}
	return a
}

func (e *exprParser) apply(op, a, b string) string {
	is := func(v bool) string {
		if v {
			return "1"
		}
		return "0"
	}
	x, errX := strconv.Atoi(a)
	y, errY := strconv.Atoi(b)
	numbers := errX == nil && errY == nil
	switch op {
	case "|":
		if !exprNull(a) {
			return a
		}
		if !exprNull(b) {
			return b
		}
		return "0"
	case "&":
		if exprNull(a) || exprNull(b) {
			return "0"
		}
		return a
	case ":":
		re, err := posixRegexp("^\\("+b+"\\)", false, "")
		if err != nil {
			e.err = err
			return ""
		}
		// the group around b is the first one
		m := re.FindStringSubmatch(a)
		switch {
		case re.NumSubexp() > 1 && m == nil:
			return ""
		case re.NumSubexp() > 1:
			return m[2]
		case m == nil:
			return "0"
		}
		return strconv.Itoa(utf8.RuneCountInString(m[0]))
	case "+", "-", "*", "/", "%":
		if !numbers {
			e.err = fmt.Errorf("non-integer argument")
			return ""
		}
		if y == 0 && (op == "/" || op == "%") {
			e.err = fmt.Errorf("division by zero")
			return ""
		}
		return strconv.Itoa(map[string]func() int{
			"+": func() int { return x + y }, "-": func() int { return x - y }, "*": func() int { return x * y },
			"/": func() int { return x / y }, "%": func() int { return x % y },
		}[op]())
	}
	c := strings.Compare(a, b)
	if numbers {
		c = x - y
	}
	switch op {
	case "<":
		return is(c < 0)
	case "<=":
		return is(c <= 0)
	case "=", "==":
		return is(c == 0)
	case "!=":
		return is(c != 0)
	case ">=":
		return is(c >= 0)
	}
	return is(c > 0)
}
