package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"maps"
	"net"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"slices"
	"sort"
	"strconv"
	"strings"
	"time"

	"mvdan.cc/sh/v3/expand"
	"mvdan.cc/sh/v3/interp"
)

// The tools of the shell: enough of coreutils, findutils and their friends for
// kubectl pipelines ("kubectl get pods -A | grep -v Running | wc -l") and for
// the commands and scripts of guides. They are deliberately simple: the common
// flags with the output of GNU, no locale, no options nobody types.
type util func(ctx context.Context, hc interp.HandlerContext, args []string, exec interp.ExecHandlerFunc) error

var coreutils map[string]util

func init() {
	coreutils = map[string]util{
		"awk": awk, "arch": arch, "base64": base64Cmd, "basename": basename, "bash": shCmd, "cat": cat, "chmod": chmod, "cmp": cmpCmd, "comm": comm, "cp": cp,
		"column": column, "curl": curl, "cut": cut, "date": date, "dd": dd, "diff": diffCmd, "dirname": dirname, "du": du, "egrep": grepAs("-E"),
		"env": env, "envsubst": envsubst, "expr": expr, "fgrep": grepAs("-F"),
		"find": find, "fold": fold, "free": free, "grep": grep, "git": gitCmd, "gunzip": gzipCmd("gunzip"), "gzip": gzipCmd("gzip"), "head": head, "hexdump": hexdump,
		"hostname": hostname, "id": id, "jq": jqCmd, "less": less, "ln": ln, "ls": ls, "md5sum": sumCmd("md5sum"), "mkdir": mkdir, "mktemp": mktemp,
		"more": less, "mv": mv, "nl": nl, "nproc": nproc, "od": od, "openssl": openssl, "paste": paste, "printenv": printenv, "readlink": readlink, "realpath": realpath, "rev": rev,
		"rm": rm, "rmdir": rmdir, "sed": sedCmdline, "seq": seq, "sh": shCmd, "sha1sum": sumCmd("sha1sum"), "sha256sum": sumCmd("sha256sum"), "sha512sum": sumCmd("sha512sum"),
		"shuf": shuf, "sleep": sleepCmd, "sort": sortCmd, "split": split, "stat": statCmd, "sudo": sudo, "tac": tac, "tail": tail, "tar": tarCmd, "tee": tee, "timeout": timeout,
		"touch": touch, "tr": tr, "tree": tree, "truncate": truncate, "tty": tty, "uname": uname, "uniq": uniq, "unzip": unzip, "vi": viCmd, "vim": viCmd, "watch": watch, "wc": wc,
		"wget": wget, "which": which, "whoami": whoami,
		"xargs": xargs, "xxd": xxd, "yes": yes, "zcat": gzipCmd("zcat"),
	}
}

// opts parses short flags, before, between and behind the operands. spec lists
// the flags, a trailing ":" marks a flag with a value: "n:v" knows -n <value>
// and -v. -n5, -vn5 and --long=value work. The values of a flag with "::" add
// up, one per line. A bare -<number> is stored under "#" (head -5).
func opts(name string, args []string, spec string, long map[string]string) (map[string]string, []string, error) {
	return parseOpts(name, args, spec, long, false)
}

// optsFirst takes only the flags before the first operand, for the tools that
// run a command: the flags behind it belong to that command.
func optsFirst(name string, args []string, spec string, long map[string]string) (map[string]string, []string, error) {
	return parseOpts(name, args, spec, long, true)
}

func parseOpts(name string, args []string, spec string, long map[string]string, first bool) (map[string]string, []string, error) {
	o := map[string]string{}
	set := func(f, v string) {
		if old, ok := o[f]; ok && strings.Contains(spec, f+"::") {
			v = old + "\n" + v
		}
		o[f] = v
	}
	var operands []string
	for len(args) > 0 {
		a := args[0]
		if a == "--" {
			args = args[1:]
			break
		}
		if a == "-" || !strings.HasPrefix(a, "-") {
			if first {
				break
			}
			operands, args = append(operands, a), args[1:]
			continue
		}
		args = args[1:]
		if strings.HasPrefix(a, "--") {
			k, v, hasV := strings.Cut(a[2:], "=")
			short, ok := long[k]
			if !ok {
				return nil, nil, fmt.Errorf("%s: unknown option --%s", name, k)
			}
			if strings.Contains(spec, short+":") && !hasV {
				if len(args) == 0 {
					return nil, nil, fmt.Errorf("%s: option --%s needs a value", name, k)
				}
				v, args = args[0], args[1:]
			}
			set(short, v)
			continue
		}
		if _, err := strconv.Atoi(a[1:]); err == nil && strings.Contains(spec, "#") {
			o["#"] = a[1:]
			continue
		}
		for i := 1; i < len(a); i++ {
			f := string(a[i])
			j := strings.Index(spec, f)
			if j < 0 || f == ":" || f == "#" {
				return nil, nil, fmt.Errorf("%s: unknown option -%s", name, f)
			}
			if j+1 < len(spec) && spec[j+1] == ':' {
				v := a[i+1:]
				if v == "" {
					if len(args) == 0 {
						return nil, nil, fmt.Errorf("%s: option -%s needs a value", name, f)
					}
					v, args = args[0], args[1:]
				}
				set(f, v)
				break
			}
			o[f] = ""
		}
	}
	return o, append(operands, args...), nil
}

func has(o map[string]string, k string) bool { _, ok := o[k]; return ok }

func abs(hc interp.HandlerContext, p string) string {
	if filepath.IsAbs(p) {
		return p
	}
	return filepath.Join(hc.Dir, p)
}

// stdinOf is the stdin of a command, never nil.
func stdinOf(hc interp.HandlerContext) io.Reader {
	if hc.Stdin == nil {
		return strings.NewReader("")
	}
	return hc.Stdin
}

// isTerminal tells whether w is the terminal, not a pipe or a file.
func isTerminal(w io.Writer) bool {
	for {
		switch t := w.(type) {
		case ctxWriter:
			w = t.w
		case holdWriter:
			return !t.capture
		default:
			return false
		}
	}
}

// exported lists the environment of a command as name=value.
func exported(env expand.Environ) []string {
	var out []string
	env.Each(func(name string, vr expand.Variable) bool {
		if vr.Exported && vr.Kind == expand.String {
			out = append(out, name+"="+vr.Str)
		}
		return true
	})
	sort.Strings(out)
	return out
}

func fail(hc interp.HandlerContext, code int, format string, a ...any) error {
	fmt.Fprintf(hc.Stderr, format+"\n", a...)
	return interp.ExitStatus(uint8(code))
}

// openInput opens a file for a tool. "-" and /dev/stdin are its stdin.
func openInput(hc interp.HandlerContext, name string) (io.ReadCloser, error) {
	if name == "-" || name == "/dev/stdin" {
		return io.NopCloser(stdinOf(hc)), nil
	}
	return os.Open(abs(hc, name))
}

func readInput(hc interp.HandlerContext, name string) ([]byte, error) {
	r, err := openInput(hc, name)
	if err != nil {
		return nil, err
	}
	defer r.Close()
	return io.ReadAll(r)
}

type nopWriteCloser struct{ io.Writer }

func (nopWriteCloser) Close() error { return nil }

// openOutput opens a file that a tool writes. "-", /dev/stdout, /dev/stderr and
// /dev/tty are its output.
func openOutput(hc interp.HandlerContext, name string, flag int) (io.WriteCloser, error) {
	switch name {
	case "-", "/dev/stdout", "/dev/tty":
		return nopWriteCloser{hc.Stdout}, nil
	case "/dev/stderr":
		return nopWriteCloser{hc.Stderr}, nil
	}
	return os.OpenFile(abs(hc, name), flag, 0o644)
}

// inputs calls fn for stdin or each named file ("-" is stdin).
func inputs(hc interp.HandlerContext, name string, files []string, fn func(file string, r io.Reader) error) error {
	if len(files) == 0 {
		files = []string{"-"}
	}
	code := 0
	for _, f := range files {
		r, err := openInput(hc, f)
		if err != nil {
			fmt.Fprintf(hc.Stderr, "%s: %s: %v\n", name, f, unwrap(err))
			code = 1
			continue
		}
		defer r.Close()
		if err := fn(f, r); err != nil {
			return err
		}
	}
	return exitCode(code)
}

// unwrap drops the operation and the path, which the tools print themselves.
func unwrap(err error) error {
	switch e := err.(type) {
	case *fs.PathError:
		return e.Err
	case *os.LinkError:
		return e.Err
	}
	return err
}

func lines(r io.Reader) []string {
	b, _ := io.ReadAll(r)
	s := strings.TrimSuffix(string(b), "\n")
	if s == "" && len(b) == 0 {
		return nil
	}
	return strings.Split(s, "\n")
}

func count(o map[string]string, def int) (int, error) {
	v, ok := o["n"]
	if !ok {
		v, ok = o["#"]
	}
	if !ok {
		return def, nil
	}
	return strconv.Atoi(strings.TrimPrefix(v, "+"))
}

func wc(_ context.Context, hc interp.HandlerContext, args []string, _ interp.ExecHandlerFunc) error {
	o, args, err := opts("wc", args, "lwc", map[string]string{"lines": "l", "words": "w", "bytes": "c"})
	if err != nil {
		return fail(hc, 2, "%v", err)
	}
	if len(o) == 0 {
		o = map[string]string{"l": "", "w": "", "c": ""}
	}
	return inputs(hc, "wc", args, func(file string, r io.Reader) error {
		// count piece by piece: the input may be larger than the memory
		var lines, words, size int
		inWord := false
		buf := make([]byte, 64<<10)
		for {
			n, err := r.Read(buf)
			size += n
			lines += bytes.Count(buf[:n], []byte("\n"))
			if has(o, "w") {
				for _, c := range buf[:n] {
					if c == ' ' || c-'\t' < 5 {
						inWord = false
					} else if !inWord {
						inWord = true
						words++
					}
				}
			}
			if err != nil {
				break
			}
		}
		var f []string
		if has(o, "l") {
			f = append(f, strconv.Itoa(lines))
		}
		if has(o, "w") {
			f = append(f, strconv.Itoa(words))
		}
		if has(o, "c") {
			f = append(f, strconv.Itoa(size))
		}
		if file != "-" {
			f = append(f, file)
		}
		fmt.Fprintln(hc.Stdout, strings.Join(f, " "))
		return nil
	})
}

func uniq(_ context.Context, hc interp.HandlerContext, args []string, _ interp.ExecHandlerFunc) error {
	o, args, err := opts("uniq", args, "cdui", map[string]string{"count": "c", "repeated": "d", "unique": "u", "ignore-case": "i"})
	if err != nil {
		return fail(hc, 2, "%v", err)
	}
	return inputs(hc, "uniq", args, func(_ string, r io.Reader) error {
		l := lines(r)
		for i := 0; i < len(l); {
			j := i
			for j < len(l) && (l[j] == l[i] || has(o, "i") && strings.EqualFold(l[j], l[i])) {
				j++
			}
			switch {
			case has(o, "d") && j-i < 2, has(o, "u") && j-i > 1:
			case has(o, "c"):
				fmt.Fprintf(hc.Stdout, "%7d %s\n", j-i, l[i])
			default:
				fmt.Fprintln(hc.Stdout, l[i])
			}
			i = j
		}
		return nil
	})
}

func cut(_ context.Context, hc interp.HandlerContext, args []string, _ interp.ExecHandlerFunc) error {
	o, args, err := opts("cut", args, "d:f:c:b:s", map[string]string{"delimiter": "d", "fields": "f", "characters": "c", "bytes": "b", "only-delimited": "s"})
	if err != nil {
		return fail(hc, 2, "%v", err)
	}
	var list string
	n := 0
	for _, k := range []string{"f", "c", "b"} {
		if v, ok := o[k]; ok {
			list = v
			n++
		}
	}
	if n != 1 {
		return fail(hc, 2, "usage: cut -f list [-d delim] [-s] [file...], cut -c list [file...]")
	}
	d := "\t"
	if v, ok := o["d"]; ok {
		d = v
	}
	ranges, err := cutList(list)
	if err != nil {
		return fail(hc, 2, "cut: %v", err)
	}
	return inputs(hc, "cut", args, func(_ string, r io.Reader) error {
		for _, l := range lines(r) {
			f, sep := strings.Split(l, ""), "" // characters, as Unicode
			if has(o, "f") {
				if f, sep = strings.Split(l, d), d; len(f) == 1 {
					if !has(o, "s") {
						fmt.Fprintln(hc.Stdout, l)
					}
					continue
				}
			}
			var out []string
			for i := range f {
				for _, rg := range ranges {
					if i+1 >= rg[0] && i+1 <= rg[1] {
						out = append(out, f[i])
						break
					}
				}
			}
			fmt.Fprintln(hc.Stdout, strings.Join(out, sep))
		}
		return nil
	})
}

// cutList reads the list of cut: "1,3-5,7-".
func cutList(list string) ([][2]int, error) {
	var out [][2]int
	for _, part := range strings.Split(list, ",") {
		lo, hi, isRange := strings.Cut(part, "-")
		a, _ := strconv.Atoi(lo)
		b := a
		if isRange {
			b = 1 << 30
			if hi != "" {
				b, _ = strconv.Atoi(hi)
			}
			if lo == "" {
				a = 1
			}
		}
		if a < 1 || b < a {
			return nil, fmt.Errorf("invalid list %q", list)
		}
		out = append(out, [2]int{a, b})
	}
	return out, nil
}

func base64Cmd(_ context.Context, hc interp.HandlerContext, args []string, _ interp.ExecHandlerFunc) error {
	o, args, err := opts("base64", args, "dw:", map[string]string{"decode": "d", "wrap": "w"})
	if err != nil {
		return fail(hc, 2, "%v", err)
	}
	return inputs(hc, "base64", args, func(_ string, r io.Reader) error {
		b, _ := io.ReadAll(r)
		if has(o, "d") {
			s := strings.Join(strings.Fields(string(b)), "")
			out, err := base64.StdEncoding.DecodeString(s)
			if err != nil {
				out, err = base64.RawStdEncoding.DecodeString(strings.TrimRight(s, "="))
			}
			if err != nil {
				return fail(hc, 1, "base64: invalid input")
			}
			hc.Stdout.Write(out)
			return nil
		}
		s := base64.StdEncoding.EncodeToString(b)
		w := 76
		if v, ok := o["w"]; ok {
			w, _ = strconv.Atoi(v)
		}
		if w <= 0 { // no line end either, as for "base64 -w0" into a manifest
			_, err := io.WriteString(hc.Stdout, s)
			return err
		}
		for len(s) > w {
			fmt.Fprintln(hc.Stdout, s[:w])
			s = s[w:]
		}
		fmt.Fprintln(hc.Stdout, s)
		return nil
	})
}

func mkdir(_ context.Context, hc interp.HandlerContext, args []string, _ interp.ExecHandlerFunc) error {
	o, args, err := opts("mkdir", args, "p", map[string]string{"parents": "p"})
	if err != nil {
		return fail(hc, 2, "%v", err)
	}
	for _, a := range args {
		if has(o, "p") {
			err = os.MkdirAll(abs(hc, a), 0o755)
		} else {
			err = os.Mkdir(abs(hc, a), 0o755)
		}
		if err != nil {
			return fail(hc, 1, "mkdir: %s: %v", a, unwrap(err))
		}
	}
	return nil
}

func rm(_ context.Context, hc interp.HandlerContext, args []string, _ interp.ExecHandlerFunc) error {
	o, args, err := opts("rm", args, "rfR", map[string]string{"recursive": "r", "force": "f"})
	if err != nil {
		return fail(hc, 2, "%v", err)
	}
	code := 0
	for _, a := range args {
		p := abs(hc, a)
		if _, err := os.Lstat(p); err != nil {
			if !has(o, "f") {
				fmt.Fprintf(hc.Stderr, "rm: %s: %v\n", a, unwrap(err))
				code = 1
			}
			continue
		}
		if has(o, "r") || has(o, "R") {
			err = os.RemoveAll(p)
		} else {
			err = os.Remove(p)
		}
		if err != nil {
			fmt.Fprintf(hc.Stderr, "rm: %s: %v\n", a, unwrap(err))
			code = 1
		}
	}
	return exitCode(code)
}

func touch(_ context.Context, hc interp.HandlerContext, args []string, _ interp.ExecHandlerFunc) error {
	o, args, err := opts("touch", args, "acmd:r:", map[string]string{"no-create": "c", "date": "d", "reference": "r"})
	if err != nil {
		return fail(hc, 1, "%v", err)
	}
	at := time.Now()
	if d, ok := o["d"]; ok {
		if at, err = parseDate(d, at); err != nil {
			return fail(hc, 1, "touch: %v", err)
		}
	}
	if r, ok := o["r"]; ok {
		fi, err := os.Stat(abs(hc, r))
		if err != nil {
			return fail(hc, 1, "touch: %s: %v", r, unwrap(err))
		}
		at = fi.ModTime()
	}
	code := 0
	for _, a := range args {
		name := abs(hc, a)
		if _, err := os.Stat(name); errors.Is(err, fs.ErrNotExist) {
			if has(o, "c") {
				continue
			}
			f, err := os.OpenFile(name, os.O_CREATE|os.O_WRONLY, 0o644)
			if err != nil {
				fmt.Fprintf(hc.Stderr, "touch: cannot touch '%s': %v\n", a, unwrap(err))
				code = 1
				continue
			}
			f.Close()
		}
		if err := os.Chtimes(name, at, at); err != nil {
			fmt.Fprintf(hc.Stderr, "touch: cannot touch '%s': %v\n", a, unwrap(err))
			code = 1
		}
	}
	return exitCode(code)
}

func tee(_ context.Context, hc interp.HandlerContext, args []string, _ interp.ExecHandlerFunc) error {
	o, args, err := opts("tee", args, "a", map[string]string{"append": "a"})
	if err != nil {
		return fail(hc, 2, "%v", err)
	}
	flag := os.O_CREATE | os.O_WRONLY | os.O_TRUNC
	if has(o, "a") {
		flag = os.O_CREATE | os.O_WRONLY | os.O_APPEND
	}
	ws := []io.Writer{hc.Stdout}
	for _, a := range args {
		f, err := openOutput(hc, a, flag)
		if err != nil {
			return fail(hc, 1, "tee: %s: %v", a, unwrap(err))
		}
		defer f.Close()
		ws = append(ws, f)
	}
	_, err = io.Copy(io.MultiWriter(ws...), hc.Stdin)
	return err
}

func seq(_ context.Context, hc interp.HandlerContext, args []string, _ interp.ExecHandlerFunc) error {
	sep, wide := "\n", false
	for len(args) > 0 && len(args[0]) > 1 && args[0][0] == '-' && strings.Contains("sw", args[0][1:2]) {
		a := args[0]
		args = args[1:]
		if a == "-w" {
			wide = true
			continue
		}
		if a = a[2:]; a == "" && len(args) > 0 {
			a, args = args[0], args[1:]
		}
		sep = a
	}
	n := make([]int, len(args))
	for i, a := range args {
		v, err := strconv.Atoi(a)
		if err != nil {
			return fail(hc, 1, "seq: invalid number %q", a)
		}
		n[i] = v
	}
	first, step, last := 1, 1, 0
	switch len(n) {
	case 1:
		last = n[0]
	case 2:
		first, last = n[0], n[1]
	case 3:
		first, step, last = n[0], n[1], n[2]
	default:
		return fail(hc, 1, "usage: seq [-w] [-s separator] [first [step]] last")
	}
	if step == 0 {
		return fail(hc, 1, "seq: step must not be 0")
	}
	width := 0
	if wide {
		width = max(len(strconv.Itoa(first)), len(strconv.Itoa(last)))
	}
	in := func(i int) bool { return step > 0 && i <= last || step < 0 && i >= last }
	for i := first; in(i); i += step {
		end := sep
		if !in(i + step) {
			end = "\n"
		}
		// A failed write ends seq, like SIGPIPE: Ctrl-C, or "| head" that
		// read enough.
		if _, err := fmt.Fprintf(hc.Stdout, "%0*d%s", width, i, end); err != nil {
			return interp.ExitStatus(141)
		}
	}
	return nil
}

// wget downloads with the fetch() of the browser (net/http on js/wasm), so
// only servers that send CORS headers work, raw.githubusercontent.com does.
// localhost stays in the wasm: kubectl port-forward 8080:80 & then
// wget -qO- localhost:8080 reaches the pod. So do the addresses of the
// cluster (podnet.go): wget 10.244.0.2.
func wget(ctx context.Context, hc interp.HandlerContext, args []string, _ interp.ExecHandlerFunc) error {
	o, urls, err := opts("wget", args, "qvScNO:P:T:t:n:U:H::D:Esk", map[string]string{
		"quiet": "q", "verbose": "v", "output-document": "O", "directory-prefix": "P", "server-response": "S", "spider": "s",
		"timeout": "T", "connect-timeout": "T", "read-timeout": "T", "tries": "t", "header": "H", "user-agent": "U", "post-data": "D",
		"no-verbose": "v", "no-clobber": "c", "continue": "c", "timestamping": "N", "no-check-certificate": "k",
		"show-progress": "v", "no-cache": "E", "no-proxy": "E", "content-disposition": "E", "https-only": "E",
	})
	if err != nil {
		return fail(hc, 2, "%v", err)
	}
	if len(urls) == 0 {
		return fail(hc, 2, "usage: wget [-q] [-O file] [-P directory] [-S] [--spider] [-T seconds] [--header 'name: value'] [--post-data data] url...")
	}
	if has(o, "O") && o["O"] != "-" && len(urls) > 1 {
		return fail(hc, 2, "wget: -O with several urls is not supported")
	}
	if v := o["T"]; v != "" {
		seconds, err := strconv.ParseFloat(v, 64)
		if err != nil || seconds < 0 {
			return fail(hc, 2, "wget: -T: invalid time period %q", v)
		}
		if seconds > 0 {
			var cancel context.CancelFunc
			ctx, cancel = context.WithTimeoutCause(ctx, time.Duration(seconds*float64(time.Second)), errTimedOut)
			defer cancel()
		}
	}
	for _, raw := range urls {
		u, err := wgetURL(raw)
		if err != nil {
			return fail(hc, 1, "wget: %v", err)
		}
		name := o["O"]
		if !has(o, "O") {
			if name = path.Base(u.Path); name == "/" || name == "." || name == "" {
				name = "index.html"
			}
			name = filepath.Join(o["P"], name)
		}
		if err := download(ctx, hc, u.String(), name, o); err != nil {
			return err
		}
	}
	return nil
}

var errTimedOut = errors.New("download timed out")

// wgetURL parses a url of the command line. Without a scheme it is http for
// localhost (kubectl port-forward) and IP addresses (pods), and https for
// everything else.
func wgetURL(raw string) (*url.URL, error) {
	if !strings.Contains(raw, "://") {
		scheme := "https://"
		h, _, _ := strings.Cut(raw, "/")
		if host, _, err := net.SplitHostPort(h); err == nil {
			h = host
		}
		if h == "localhost" || net.ParseIP(strings.Trim(h, "[]")) != nil {
			scheme = "http://"
		}
		raw = scheme + raw
	}
	u, err := url.Parse(raw)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") {
		return nil, fmt.Errorf("%s: invalid url", raw)
	}
	if u.Hostname() == "" { // http://$IP:80 without $IP: fetch() would load a file of the page
		return nil, fmt.Errorf("%s: %w", raw, errNoHost)
	}
	return u, nil
}

var errNoHost = errors.New("no host in the url")

// wasmClient reaches localhost and the cluster. A Transport with a dialer
// skips fetch(). No keep-alive: a pooled connection would keep answering for a
// server that has stopped since.
var wasmClient = &http.Client{Transport: &http.Transport{DialContext: dialWasm, DisableKeepAlives: true}}

// inWasm tells whether host is in the in-process network of the Wasm:
// localhost, where kubectl port-forward listens, or an address of a pod, a
// Service or a node (podnet.go).
func inWasm(host string) bool {
	return host == "localhost" || host == "127.0.0.1" || host == "::1" || inClusterNet(host) || inNet(host, nodeCIDR)
}

func dialWasm(ctx context.Context, network, addr string) (net.Conn, error) {
	if host, _, err := net.SplitHostPort(addr); err == nil && (inClusterNet(host) || inNet(host, nodeCIDR)) {
		return dialCluster(ctx, network, addr)
	}
	return dialLocal(ctx, network, addr)
}

// viaFetch sends the requests that leave the Wasm: fetch() of the browser. It
// only says "Failed to fetch" when a server does not allow other pages to read
// from it, so viaFetch adds what to do. main gives it to http.DefaultClient,
// which kubectl uses for apply -f https://...
type viaFetch struct{}

func (viaFetch) RoundTrip(r *http.Request) (*http.Response, error) {
	if clusterNetReady() {
		if err := clusterCacheV.checkHost(r.URL.Hostname()); err != nil {
			return nil, err
		}
	}
	if u := sameFile(r.URL); u != nil {
		r = r.Clone(r.Context())
		r.URL, r.Host = u, ""
	}
	resp, err := http.DefaultTransport.RoundTrip(r)
	if err != nil && r.Context().Err() == nil && !inWasm(r.URL.Hostname()) {
		err = fmt.Errorf("%w (%s must allow CORS requests; if it does not, download the file and drop it on the terminal)", err, r.URL.Host)
	}
	return resp, err
}

// sameFile is where fetch() may read the file of u, or nil if u is as good.
// The documentation of Kubernetes uses k8s.io/examples/..., a redirect to
// kubernetes.io, and the raw files of GitHub are a redirect too. None of these
// allow CORS, but raw.githubusercontent.com has the same files and does.
func sameFile(u *url.URL) *url.URL {
	p := strings.Split(strings.TrimPrefix(u.Path, "/"), "/")
	switch host := u.Hostname(); {
	case (host == "k8s.io" || host == "kubernetes.io") && len(p) > 1 && p[0] == "examples":
		p = append([]string{"kubernetes", "website", "main", "content", "en"}, p...)
	case host == "github.com" && len(p) > 4 && p[2] == "raw":
		p = slices.Delete(p, 2, 3)
	default:
		return nil
	}
	return &url.URL{Scheme: "https", Host: "raw.githubusercontent.com", Path: "/" + strings.Join(p, "/")}
}

// dialLocal dials in the in-process network of the wasm. It has no resolver,
// so localhost becomes 127.0.0.1.
func dialLocal(ctx context.Context, network, addr string) (net.Conn, error) {
	if host, port, err := net.SplitHostPort(addr); err == nil && host == "localhost" {
		addr = net.JoinHostPort("127.0.0.1", port)
	}
	return (&net.Dialer{}).DialContext(ctx, network, addr)
}

// download is wget for one url, with its options.
func download(ctx context.Context, hc interp.HandlerContext, u, name string, o map[string]string) error {
	method, body := http.MethodGet, io.Reader(nil)
	if has(o, "D") {
		method, body = http.MethodPost, strings.NewReader(o["D"])
	} else if has(o, "s") {
		method = http.MethodHead
	}
	req, err := http.NewRequestWithContext(ctx, method, u, body)
	if err != nil {
		return fail(hc, 1, "wget: %v", err)
	}
	if has(o, "D") {
		req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	}
	if has(o, "U") {
		req.Header.Set("User-Agent", o["U"])
	}
	for _, h := range strings.Split(o["H"], "\n") {
		if k, v, ok := strings.Cut(h, ":"); ok {
			if v = strings.TrimSpace(v); strings.EqualFold(k, "Host") {
				req.Host = v
			}
			req.Header.Set(k, v)
		}
	}
	broken := func(err error) error {
		if context.Cause(ctx) == errTimedOut {
			return fail(hc, 4, "wget: %v", errTimedOut)
		}
		return fail(hc, 4, "wget: %v", err)
	}
	client := http.DefaultClient
	if inWasm(req.URL.Hostname()) {
		client = wasmClient
	}
	resp, err := client.Do(req)
	if err != nil {
		return broken(err)
	}
	defer resp.Body.Close()
	if has(o, "S") {
		fmt.Fprintf(hc.Stderr, "  %s %s\n", resp.Proto, resp.Status)
		for _, k := range slices.Sorted(maps.Keys(resp.Header)) {
			for _, v := range resp.Header[k] {
				fmt.Fprintf(hc.Stderr, "  %s: %s\n", k, v)
			}
		}
	}
	if resp.StatusCode >= 400 {
		return fail(hc, 8, "wget: %s: %s", u, resp.Status)
	}
	if has(o, "s") {
		if !has(o, "q") {
			fmt.Fprintln(hc.Stderr, "Remote file exists.")
		}
		return nil
	}
	w := hc.Stdout
	if name != "-" {
		if has(o, "P") {
			if err := os.MkdirAll(abs(hc, o["P"]), 0o755); err != nil {
				return fail(hc, 1, "wget: %s: %v", o["P"], unwrap(err))
			}
		}
		f, err := os.Create(abs(hc, name))
		if err != nil {
			return fail(hc, 1, "wget: %s: %v", name, unwrap(err))
		}
		defer f.Close()
		w = f
	}
	n, err := io.Copy(w, resp.Body)
	if err != nil {
		return broken(err)
	}
	if !has(o, "q") && name != "-" {
		fmt.Fprintf(hc.Stderr, "%s saved [%d bytes]\n", name, n)
	}
	return nil
}
