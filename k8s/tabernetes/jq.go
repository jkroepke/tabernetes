package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"strconv"
	"strings"

	"github.com/itchyny/gojq"
	"mvdan.cc/sh/v3/interp"
)

// jq runs filters with gojq. Two differences to the original stay: the keys of
// an object are sorted, and integers have no limit.

const jqUsage = `usage: jq [options] <filter> [file...]
  -r raw strings, -j without line ends, -a ASCII only, -c compact, --tab, --indent n
  -n no input, -s all inputs as one array, -R lines instead of JSON
  -e exit status from the last output, -S sort keys, -C color, -M no color
  -f file, --arg name value, --argjson name json, --slurpfile name file,
  --rawfile name file, --args values..., --jsonargs values...`

type jqOpts struct {
	raw, join, ascii, null, slurp, lines, status bool

	indent string
	color  bool
	filter string
	files  []string
	names  []string // of the variables, with $
	values []any
}

func jqCmd(ctx context.Context, hc interp.HandlerContext, args []string, _ interp.ExecHandlerFunc) error {
	o, err := jqArgs(hc, args)
	if err != nil {
		return fail(hc, 2, "jq: %v", err)
	}
	q, err := gojq.Parse(o.filter)
	if err != nil {
		return fail(hc, 3, "jq: error: %v in the filter %s\njq: 1 compile error", err, o.filter)
	}
	in := &jqInput{hc: hc, o: o, files: o.files}
	defer in.close()
	code, err := gojq.Compile(q,
		gojq.WithVariables(o.names),
		gojq.WithEnvironLoader(func() []string { return exported(hc.Env) }),
		gojq.WithInputIter(in),
		gojq.WithFunction("input_filename", 0, 0, func(any, []any) any {
			if in.name == "<stdin>" {
				return nil
			}
			return in.name
		}),
	)
	if err != nil {
		return fail(hc, 3, "jq: error: %v\njq: 1 compile error", err)
	}

	status := 0
	var last any
	produced := false
	for {
		var v any
		if !o.null {
			var ok bool
			if v, ok = in.Next(); !ok {
				break
			}
			if err, ok := v.(error); ok {
				fmt.Fprintf(hc.Stderr, "jq: error (at %s): %v\n", in.name, err)
				status = 5
				break
			}
		}
		it := code.RunWithContext(ctx, v, o.values...)
		for {
			r, ok := it.Next()
			if !ok {
				break
			}
			if err, ok := r.(error); ok {
				var halt *gojq.HaltError
				switch {
				case ctx.Err() != nil:
					return interp.ExitStatus(130)
				case errors.As(err, &halt):
					if v := halt.Value(); v != nil {
						if s, ok := v.(string); ok {
							io.WriteString(hc.Stderr, s)
						} else {
							b, _ := gojq.Marshal(v)
							fmt.Fprintf(hc.Stderr, "%s\n", b)
						}
					}
					return exitCode(halt.ExitCode())
				}
				fmt.Fprintf(hc.Stderr, "jq: error (at %s): %v\n", in.name, err)
				status = 5
				break
			}
			last, produced = r, true
			b, err := o.format(r)
			if err != nil {
				return fail(hc, 5, "jq: error: %v", err)
			}
			if _, err := hc.Stdout.Write(b); err != nil {
				return interp.ExitStatus(1) // like SIGPIPE
			}
		}
		if o.null {
			break
		}
	}
	if in.failed && status == 0 {
		status = 2
	}
	if status == 0 && o.status {
		switch {
		case !produced:
			status = 4
		case last == nil || last == false:
			status = 1
		}
	}
	return exitCode(status)
}

func jqArgs(hc interp.HandlerContext, args []string) (*jqOpts, error) {
	o := &jqOpts{indent: "  ", color: isTerminal(hc.Stdout)}
	named := map[string]any{}
	positional := []any{}
	set := func(name string, v any) {
		if _, ok := named[name]; !ok {
			named[name] = v
			o.names, o.values = append(o.names, "$"+name), append(o.values, v)
		}
	}
	var rest []string
	fromFile, haveFilter := "", false
	filter := func(a string) {
		o.filter, haveFilter = a, true
	}
	mode := 0 // of the operands: 0 files, 1 --args, 2 --jsonargs
	operand := func(a string) error {
		switch {
		case !haveFilter && fromFile == "":
			filter(a)
		case mode == 1:
			positional = append(positional, a)
		case mode == 2:
			v, err := jqDecode(a)
			if err != nil {
				return fmt.Errorf("invalid JSON text passed to --jsonargs\n%s", jqUsage)
			}
			positional = append(positional, v)
		default:
			rest = append(rest, a)
		}
		return nil
	}
	for i := 0; i < len(args); i++ {
		a := args[i]
		take := func(n int) ([]string, error) {
			if i+n >= len(args) {
				return nil, fmt.Errorf("%s takes %d more\n%s", a, n, jqUsage)
			}
			i += n
			return args[i-n+1 : i+1], nil
		}
		var err error
		var v []string
		switch {
		case a == "--":
			for _, a := range args[i+1:] {
				if err = operand(a); err != nil {
					break
				}
			}
			i = len(args)
		case a == "-" || !strings.HasPrefix(a, "-"):
			err = operand(a)
		case strings.HasPrefix(a, "--"):
			switch a[2:] {
			case "arg":
				if v, err = take(2); err == nil {
					set(v[0], v[1])
				}
			case "argjson":
				if v, err = take(2); err == nil {
					j, err2 := jqDecode(v[1])
					if err2 != nil {
						return nil, fmt.Errorf("invalid JSON text passed to --argjson\n%s", jqUsage)
					}
					set(v[0], j)
				}
			case "slurpfile", "rawfile":
				if v, err = take(2); err == nil {
					b, err2 := os.ReadFile(abs(hc, v[1]))
					if err2 != nil {
						return nil, fmt.Errorf("bad JSON in %s %s %s: %w", a, v[0], v[1], unwrap(err2))
					}
					if a == "--rawfile" {
						set(v[0], string(b))
						break
					}
					all := []any{}
					for d := jqDecoder(bytes.NewReader(b)); ; {
						var j any
						if err2 := d.Decode(&j); err2 == io.EOF {
							break
						} else if err2 != nil {
							return nil, fmt.Errorf("bad JSON in %s %s %s: %w", a, v[0], v[1], err2)
						}
						all = append(all, j)
					}
					set(v[0], all)
				}
			case "args":
				mode = 1
			case "jsonargs":
				mode = 2
			case "indent":
				if v, err = take(1); err == nil {
					n, err2 := strconv.Atoi(v[0])
					if err2 != nil || n < 0 || n > 7 {
						return nil, errors.New("cannot indent more than 7 characters")
					}
					o.indent = strings.Repeat(" ", n)
				}
			case "from-file":
				if v, err = take(1); err == nil {
					fromFile = v[0]
				}
			case "tab":
				o.indent = "\t"
			case "raw-output":
				o.raw = true
			case "join-output":
				o.raw, o.join = true, true
			case "ascii-output":
				o.ascii = true
			case "compact-output":
				o.indent = ""
			case "null-input":
				o.null = true
			case "slurp":
				o.slurp = true
			case "raw-input":
				o.lines = true
			case "exit-status":
				o.status = true
			case "sort-keys", "unbuffered":
			case "color-output":
				o.color = true
			case "monochrome-output":
				o.color = false
			case "version":
				return nil, errors.New("gojq in tabernetes")
			case "help":
				return nil, errors.New(jqUsage)
			default:
				err = fmt.Errorf("unknown option %s\n%s", a, jqUsage)
			}
		default:
			for _, f := range a[1:] {
				switch f {
				case 'r':
					o.raw = true
				case 'j':
					o.raw, o.join = true, true
				case 'a':
					o.ascii = true
				case 'c':
					o.indent = ""
				case 'n':
					o.null = true
				case 's':
					o.slurp = true
				case 'R':
					o.lines = true
				case 'e':
					o.status = true
				case 'S':
				case 'C':
					o.color = true
				case 'M':
					o.color = false
				case 'f':
					if v, err = take(1); err == nil {
						fromFile = v[0]
					}
				case 'h':
					return nil, errors.New(jqUsage)
				default:
					err = fmt.Errorf("unknown option -%c\n%s", f, jqUsage)
				}
			}
		}
		if err != nil {
			return nil, err
		}
	}
	if fromFile != "" {
		// the first operand came before -f: it is a file
		if haveFilter {
			rest = append([]string{o.filter}, rest...)
		}
		b, err := os.ReadFile(abs(hc, fromFile))
		if err != nil {
			return nil, fmt.Errorf("error: could not open %s: %w", fromFile, unwrap(err))
		}
		filter(string(b))
	}
	if !haveFilter {
		return nil, errors.New("no filter\n" + jqUsage)
	}
	o.files = rest
	byName := make(map[string]any, len(named))
	for k, v := range named {
		byName[k] = v
	}
	o.names = append(o.names, "$ARGS")
	o.values = append(o.values, map[string]any{"positional": positional, "named": byName})
	return o, nil
}

func jqDecoder(r io.Reader) *json.Decoder {
	d := json.NewDecoder(r)
	d.UseNumber()
	return d
}

func jqDecode(s string) (any, error) {
	var v any
	d := jqDecoder(strings.NewReader(s))
	if err := d.Decode(&v); err != nil {
		return nil, err
	}
	if _, err := d.Token(); err != io.EOF {
		return nil, errors.New("more than one value")
	}
	return v, nil
}

// jqInput gives the inputs one by one, to the filter and to input and inputs
// inside of it.
type jqInput struct {
	hc     interp.HandlerContext
	o      *jqOpts
	files  []string
	name   string // for messages
	f      *os.File
	dec    *json.Decoder
	lines  *bytes.Buffer // -R
	begun  bool
	done   bool // -s gave its only value, or an error ended the inputs
	failed bool // a file is missing
}

func (in *jqInput) open() bool {
	if len(in.files) == 0 && !in.begun {
		in.files = []string{"-"}
	}
	in.begun = true
	for len(in.files) > 0 {
		name := in.files[0]
		in.files = in.files[1:]
		var r io.Reader = in.hc.Stdin
		in.name = "<stdin>"
		if name != "-" {
			f, err := os.Open(abs(in.hc, name))
			if err != nil {
				fmt.Fprintf(in.hc.Stderr, "jq: error: Could not open file %s: %v\n", name, unwrap(err))
				in.failed = true
				continue
			}
			in.f, r, in.name = f, f, name
		}
		if r == nil {
			r = strings.NewReader("")
		}
		if in.o.lines {
			b, _ := io.ReadAll(r)
			in.lines = bytes.NewBuffer(b)
		} else {
			in.dec = jqDecoder(r)
		}
		return true
	}
	return false
}

func (in *jqInput) close() {
	if in.f != nil {
		in.f.Close()
	}
	in.f, in.dec, in.lines = nil, nil, nil
}

func (in *jqInput) Next() (any, bool) {
	if in.done {
		return nil, false
	}
	if !in.o.slurp {
		v, ok := in.one()
		if _, bad := v.(error); bad {
			in.done = true
		}
		return v, ok
	}
	in.done = true
	if in.o.lines {
		var all strings.Builder
		for in.open() {
			all.Write(in.lines.Bytes())
			in.close()
		}
		return all.String(), true
	}
	all := []any{}
	for {
		v, ok := in.one()
		if !ok {
			return all, true
		}
		if err, bad := v.(error); bad {
			return err, true
		}
		all = append(all, v)
	}
}

func (in *jqInput) one() (any, bool) {
	for in.dec != nil || in.lines != nil || in.open() {
		if in.lines != nil {
			if l, err := in.lines.ReadString('\n'); l != "" {
				if err == nil {
					l = l[:len(l)-1]
				}
				return l, true
			}
			in.close()
			continue
		}
		var v any
		switch err := in.dec.Decode(&v); {
		case err == nil:
			return v, true
		case err != io.EOF:
			return err, true
		}
		in.close()
	}
	return nil, false
}

// format returns the text of one output.
func (o *jqOpts) format(v any) ([]byte, error) {
	if s, ok := v.(string); ok && o.raw {
		if o.join {
			return []byte(s), nil
		}
		return []byte(s + "\n"), nil
	}
	b, err := gojq.Marshal(v)
	if err != nil {
		return nil, err
	}
	if o.ascii {
		b = jqASCII(b)
	}
	if o.indent != "" {
		var buf bytes.Buffer
		if err := json.Indent(&buf, b, "", o.indent); err != nil {
			return nil, err
		}
		b = buf.Bytes()
	}
	if o.color {
		b = jqColors(b)
	}
	if !o.join {
		b = append(b, '\n')
	}
	return b, nil
}

func jqASCII(b []byte) []byte {
	var out []byte
	for _, r := range string(b) {
		switch {
		case r < 0x80:
			out = append(out, byte(r))
		case r >= 0x10000:
			r -= 0x10000
			out = fmt.Appendf(out, `\u%04x\u%04x`, 0xd800+r>>10, 0xdc00+r&0x3ff)
		default:
			out = fmt.Appendf(out, `\u%04x`, r)
		}
	}
	return out
}

// jqColors adds the colors of jq 1.8 to a JSON text.
func jqColors(b []byte) []byte {
	const null, plain, str, structure, key = "0;90", "0;39", "0;32", "1;39", "34;1"
	out := make([]byte, 0, 2*len(b))
	paint := func(color string, t []byte) {
		out = append(append(append(out, "\x1b["+color+"m"...), t...), "\x1b[0m"...)
	}
	for i := 0; i < len(b); {
		j := i + 1
		switch c := b[i]; {
		case c == '"':
			for ; b[j] != '"'; j++ {
				if b[j] == '\\' {
					j++
				}
			}
			j++
			if j < len(b) && b[j] == ':' {
				paint(key, b[i:j])
			} else {
				paint(str, b[i:j])
			}
		case strings.IndexByte("{}[],:", c) >= 0:
			paint(structure, b[i:j])
		case c == ' ' || c == '\n' || c == '\t':
			out = append(out, c)
		default:
			for j < len(b) && strings.IndexByte("{}[],: \n\t", b[j]) < 0 {
				j++
			}
			if c == 'n' {
				paint(null, b[i:j])
			} else {
				paint(plain, b[i:j])
			}
		}
		i = j
	}
	return out
}
