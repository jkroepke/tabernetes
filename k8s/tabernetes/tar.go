package main

import (
	"archive/tar"
	"bufio"
	"compress/bzip2"
	"compress/gzip"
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

	"mvdan.cc/sh/v3/interp"
)

// tarOldStyle turns the letters without a dash into options: in tar cfz a.tgz x
// the values follow in the order of their letters, so f is a.tgz and not z.
func tarOldStyle(args []string) []string {
	if len(args) == 0 || args[0] == "" || args[0][0] == '-' {
		return args
	}
	var o []string
	rest := args[1:]
	for _, c := range args[0] {
		o = append(o, "-"+string(c))
		if strings.ContainsRune("fCX", c) && len(rest) > 0 {
			o, rest = append(o, rest[0]), rest[1:]
		}
	}
	return append(o, rest...)
}

// tarCmd packs, unpacks and lists archives: tar xzf, tar -czf, tar tvf.
func tarCmd(ctx context.Context, hc interp.HandlerContext, args []string, _ interp.ExecHandlerFunc) error {
	args = tarOldStyle(args)
	o, names, err := opts("tar", args, "cxtzjJavpPkmhOf:C:X::S:", map[string]string{
		"create": "c", "extract": "x", "get": "x", "list": "t", "gzip": "z", "bzip2": "j", "xz": "J", "auto-compress": "a", "verbose": "v", "file": "f",
		"directory": "C", "exclude": "X", "strip-components": "S", "to-stdout": "O", "same-permissions": "p", "preserve-permissions": "p",
		"absolute-names": "P", "keep-old-files": "k", "touch": "m", "dereference": "h",
		"no-same-owner": "p", "no-same-permissions": "p", "numeric-owner": "p", "overwrite": "p",
	})
	if err != nil {
		return fail(hc, 2, "%v", err)
	}
	t := &tarRun{ctx: ctx, hc: hc, opts: o, names: names, dir: hc.Dir}
	if has(o, "C") {
		t.dir = abs(hc, o["C"])
		if st, err := os.Stat(t.dir); err != nil || !st.IsDir() {
			return fail(hc, 2, "tar: %s: Cannot open: No such file or directory\ntar: Error is not recoverable: exiting now", o["C"])
		}
	}
	if has(o, "S") {
		if t.strip, err = strconv.Atoi(o["S"]); err != nil {
			return fail(hc, 2, "tar: %s: Invalid number of elements", o["S"])
		}
	}
	switch {
	case has(o, "c") && len(names) == 0:
		return fail(hc, 2, "tar: Cowardly refusing to create an empty archive\nTry 'tar --help' or 'tar --usage' for more information.")
	case has(o, "c"):
		err = t.create()
	case has(o, "x"), has(o, "t"):
		err = t.read()
	default:
		return fail(hc, 2, "tar: You must specify one of the '-ctx' options")
	}
	if err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return fail(hc, 2, "tar: %v\ntar: Error is not recoverable: exiting now", err)
	}
	if t.code != 0 {
		return interp.ExitStatus(uint8(t.code))
	}
	return nil
}

type tarRun struct {
	ctx     context.Context
	hc      interp.HandlerContext
	opts    map[string]string
	names   []string
	dir     string
	strip   int
	code    int
	width   int
	slashed bool // "Removing leading /" was said
}

func (t *tarRun) warn(format string, a ...any) {
	fmt.Fprintf(t.hc.Stderr, "tar: "+format+"\n", a...)
	t.code = 2
}

func (t *tarRun) excluded(name string) bool {
	if !has(t.opts, "X") {
		return false
	}
	name = strings.TrimSuffix(name, "/")
	for _, p := range strings.Split(t.opts["X"], "\n") {
		for part := name; part != ""; { // the pattern may begin at every directory
			if ok, _ := path.Match(p, part); ok {
				return true
			}
			_, part, _ = strings.Cut(part, "/")
		}
	}
	return false
}

// member is the name of a file in the archive: without a leading slash, unless
// with -P.
func (t *tarRun) member(name string) string {
	if has(t.opts, "P") || !strings.HasPrefix(name, "/") {
		return name
	}
	if !t.slashed {
		fmt.Fprintln(t.hc.Stderr, "tar: Removing leading `/' from member names")
		t.slashed = true
	}
	return strings.TrimLeft(name, "/")
}

func (t *tarRun) create() (err error) {
	out := t.hc.Stdout
	file := t.opts["f"]
	if file != "" && file != "-" {
		f, err := os.Create(abs(t.hc, file))
		if err != nil {
			return fmt.Errorf("%s: Cannot open: %v", file, unwrap(err))
		}
		defer func() { err = errors.Join(err, f.Close()) }()
		out = f
	} else if isTerminal(out) {
		return errors.New("Refusing to write archive contents to terminal (missing -f option?)")
	}
	if has(t.opts, "j") || has(t.opts, "J") {
		return errors.New("only gzip (-z) is there to compress")
	}
	if has(t.opts, "z") || has(t.opts, "a") && (strings.HasSuffix(file, "gz")) {
		z := gzip.NewWriter(out)
		defer func() { err = errors.Join(err, z.Close()) }()
		out = z
	}
	w := tar.NewWriter(out)
	for _, name := range t.names {
		root := name
		if !filepath.IsAbs(root) {
			root = filepath.Join(t.dir, root)
		}
		if _, err := os.Lstat(root); err != nil {
			t.warn("%s: Cannot stat: %v", name, unwrap(err))
			continue
		}
		err := filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
			if err != nil || t.ctx.Err() != nil {
				return errors.Join(err, t.ctx.Err())
			}
			rel, _ := filepath.Rel(root, p)
			in := strings.TrimSuffix(name, "/")
			if rel != "." {
				in += "/" + rel
			}
			if in = t.member(in); in == "" {
				return nil
			}
			if t.excluded(in) {
				if d.IsDir() {
					return fs.SkipDir
				}
				return nil
			}
			if file != "" && p == abs(t.hc, file) {
				t.warn("%s: archive cannot contain itself; not dumped", in)
				t.code = 0
				return nil
			}
			return t.add(w, p, in)
		})
		if err != nil {
			return err
		}
	}
	if t.code != 0 {
		fmt.Fprintln(t.hc.Stderr, "tar: Exiting with failure status due to previous errors")
	}
	return w.Close()
}

func (t *tarRun) add(w *tar.Writer, p, name string) error {
	st, err := os.Lstat(p)
	if err == nil && has(t.opts, "h") {
		st, err = os.Stat(p)
	}
	if err != nil {
		return err
	}
	link := ""
	if st.Mode()&fs.ModeSymlink != 0 {
		if link, err = os.Readlink(p); err != nil {
			return err
		}
	}
	h, err := tar.FileInfoHeader(st, link)
	if err != nil {
		return err
	}
	h.Name, h.Uname, h.Gname = name, "root", "root"
	if st.IsDir() {
		h.Name += "/"
	}
	h.ModTime = h.ModTime.Truncate(time.Second)
	if has(t.opts, "v") {
		to := t.hc.Stdout
		if t.opts["f"] == "" || t.opts["f"] == "-" {
			to = t.hc.Stderr
		}
		fmt.Fprintln(to, h.Name)
	}
	if err := w.WriteHeader(h); err != nil {
		return err
	}
	if !st.Mode().IsRegular() {
		return nil
	}
	f, err := os.Open(p)
	if err != nil {
		return err
	}
	defer f.Close()
	_, err = io.Copy(w, f)
	return err
}

// open returns the archive without its compression, which tar finds out itself.
func (t *tarRun) open() (io.Reader, func(), error) {
	in, done := stdinOf(t.hc), func() {}
	if file := t.opts["f"]; file != "" && file != "-" {
		f, err := os.Open(abs(t.hc, file))
		if err != nil {
			return nil, nil, fmt.Errorf("%s: Cannot open: %v", file, unwrap(err))
		}
		in, done = f, func() { f.Close() }
	}
	r := bufio.NewReader(in)
	magic, _ := r.Peek(6)
	switch s := string(magic); {
	case strings.HasPrefix(s, "\x1f\x8b"):
		z, err := gzip.NewReader(r)
		if err != nil {
			done()
			return nil, nil, err
		}
		return z, done, nil
	case strings.HasPrefix(s, "BZh"):
		return bzip2.NewReader(r), done, nil
	case strings.HasPrefix(s, "\xfd7zXZ"), strings.HasPrefix(s, "\x28\xb5\x2f\xfd"):
		done()
		return nil, nil, errors.New("only archives with gzip and bzip2 can be read here")
	case has(t.opts, "z") && len(s) > 0:
		done()
		return nil, nil, errors.New("gzip: stdin: not in gzip format")
	}
	return r, done, nil
}

func (t *tarRun) read() error {
	in, done, err := t.open()
	if err != nil {
		return err
	}
	defer done()
	found := make([]bool, len(t.names))
	dirs := map[string]*tar.Header{}
	r := tar.NewReader(in)
	for {
		if err := t.ctx.Err(); err != nil {
			return err
		}
		h, err := r.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			if errors.Is(err, tar.ErrHeader) {
				return errors.New("This does not look like a tar archive")
			}
			return err
		}
		if len(t.names) > 0 {
			i := slices.IndexFunc(t.names, func(n string) bool {
				n = strings.TrimSuffix(n, "/")
				return strings.TrimSuffix(h.Name, "/") == n || strings.HasPrefix(h.Name, n+"/")
			})
			if i < 0 {
				continue
			}
			found[i] = true
		}
		if h.Typeflag == tar.TypeXGlobalHeader || t.excluded(h.Name) {
			continue
		}
		if has(t.opts, "t") {
			t.list(h)
			continue
		}
		if err := t.extract(r, h, dirs); err != nil {
			t.warn("%s: %v", h.Name, unwrap(err))
		}
	}
	for p, h := range dirs { // files in it changed the time of a directory
		os.Chtimes(p, h.ModTime, h.ModTime)
	}
	for i, ok := range found {
		if !ok {
			t.warn("%s: Not found in archive", t.names[i])
		}
	}
	if t.code != 0 {
		fmt.Fprintln(t.hc.Stderr, "tar: Exiting with failure status due to previous errors")
	}
	return nil
}

func (t *tarRun) list(h *tar.Header) {
	if !has(t.opts, "v") {
		fmt.Fprintln(t.hc.Stdout, h.Name)
		return
	}
	kind, link := "-", ""
	switch h.Typeflag {
	case tar.TypeDir:
		kind = "d"
	case tar.TypeSymlink:
		kind, link = "l", " -> "+h.Linkname
	case tar.TypeLink:
		kind, link = "h", " link to "+h.Linkname
	}
	mode := []byte(fs.FileMode(h.Mode & 0o777).String())
	mode[0] = kind[0]
	owner := func(name string, id int) string {
		if name == "" {
			return strconv.Itoa(id)
		}
		return name
	}
	who := owner(h.Uname, h.Uid) + "/" + owner(h.Gname, h.Gid)
	size := strconv.FormatInt(h.Size, 10)
	t.width = max(t.width, 19, len(who)+1+len(size))
	fmt.Fprintf(t.hc.Stdout, "%s %s %*s %s %s%s\n", mode, who, t.width-len(who)-1, size, h.ModTime.Local().Format("2006-01-02 15:04"), h.Name, link)
}

func (t *tarRun) extract(r io.Reader, h *tar.Header, dirs map[string]*tar.Header) error {
	name := t.member(h.Name)
	if slices.Contains(strings.Split(name, "/"), "..") && !has(t.opts, "P") {
		return errors.New("Member name contains '..'")
	}
	for range t.strip {
		_, rest, ok := strings.Cut(strings.TrimLeft(name, "/"), "/")
		if !ok || rest == "" {
			return nil
		}
		name = rest
	}
	if has(t.opts, "O") {
		if h.Typeflag == tar.TypeReg {
			_, err := io.Copy(t.hc.Stdout, r)
			return err
		}
		return nil
	}
	if has(t.opts, "v") {
		fmt.Fprintln(t.hc.Stdout, h.Name)
	}
	p := name
	if !filepath.IsAbs(p) {
		p = filepath.Join(t.dir, name)
	}
	mode := fs.FileMode(h.Mode & 0o777)
	if h.Typeflag == tar.TypeDir {
		dirs[p] = h
		return os.MkdirAll(p, mode|0o700)
	}
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		return err
	}
	if st, err := os.Lstat(p); err == nil && !st.IsDir() {
		if has(t.opts, "k") {
			return errors.New("Cannot open: File exists")
		}
		os.Remove(p)
	}
	switch h.Typeflag {
	case tar.TypeReg:
		f, err := os.OpenFile(p, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, mode)
		if err != nil {
			return err
		}
		if _, err = io.Copy(f, r); err != nil {
			f.Close()
			return err
		}
		if err := f.Close(); err != nil {
			return err
		}
		if err := os.Chmod(p, mode); err != nil {
			return err
		}
		if !has(t.opts, "m") {
			os.Chtimes(p, h.ModTime, h.ModTime)
		}
		return nil
	case tar.TypeSymlink:
		return os.Symlink(h.Linkname, p)
	case tar.TypeLink:
		b, err := os.ReadFile(filepath.Join(t.dir, h.Linkname))
		if err != nil {
			return err
		}
		return os.WriteFile(p, b, mode)
	}
	return nil // a device or a pipe
}
