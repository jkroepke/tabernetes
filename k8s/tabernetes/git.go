package main

import (
	"cmp"
	"context"
	"crypto/sha1" // #nosec G505 -- the name of a blob in git
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"maps"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall/js"
	"time"

	"mvdan.cc/sh/v3/interp"
	"sigs.k8s.io/kustomize/kyaml/filesys"
)

// Many guides start with "git clone https://github.com/...", and kustomize
// clones the bases that are on GitHub. GitHub does not allow a page to speak
// the protocol of git, but it does allow its API, which lists the files of a
// commit, and its raw files. So a clone is that list: the files are there with
// their size, and their content comes when something opens them (placeRemote in
// fs.js). There is no history, and nothing goes back to GitHub.

func init() {
	filesys.CloneGit = func(repo, ref string) (string, error) {
		r, err := parseGitURL(repo)
		if err != nil {
			return "", err
		}
		t, err := r.tree(context.Background(), cmp.Or(ref, "HEAD"))
		if err != nil {
			return "", err
		}
		dir, err := os.MkdirTemp("", "kustomize-")
		if err != nil {
			return "", err
		}
		if err := t.update(context.Background(), dir, &gitTree{}); err != nil {
			os.RemoveAll(dir)
			return "", err
		}
		return dir, nil
	}
}

const (
	gitState   = ".git/tabernetes.json"
	maxGitTree = 20000 // files: each one costs a record in IndexedDB
)

// where GitHub is, for the tests
var githubAPI, githubRaw = "https://api.github.com", "https://raw.githubusercontent.com"

type githubRepo struct{ owner, name string }

func (r githubRepo) String() string { return "https://github.com/" + r.owner + "/" + r.name }

var gitURL = regexp.MustCompile(`^(?:(?:https?|git|ssh)://)?(?:[^@/]*@)?(?:www\.)?github\.com[:/]/*([\w.-]+)/([\w.-]+?)(?:\.git)?/*$`)

func parseGitURL(raw string) (githubRepo, error) {
	m := gitURL.FindStringSubmatch(raw)
	if m == nil {
		return githubRepo{}, fmt.Errorf("unable to access '%s': the tab reaches public repositories on github.com only", raw)
	}
	return githubRepo{m[1], m[2]}, nil
}

// gitTree has the files of a commit. It is also what a clone remembers.
type gitTree struct {
	Repo    string             `json:"repo"`
	Ref     string             `json:"ref"` // what git pull follows
	Commit  string             `json:"commit"`
	Subject string             `json:"-"`
	Files   map[string]gitFile `json:"files"`
}

type gitFile struct {
	SHA  string `json:"sha"`
	Mode string `json:"mode"`
	Size int64  `json:"-"`
}

var errNoRef = errors.New("no such branch, tag or commit")

// tree asks GitHub for the files of ref: a branch, a tag, a commit or HEAD.
func (r githubRepo) tree(ctx context.Context, ref string) (*gitTree, error) {
	var c struct {
		SHA    string `json:"sha"`
		Commit struct {
			Message string `json:"message"`
			Tree    struct {
				SHA string `json:"sha"`
			} `json:"tree"`
		} `json:"commit"`
	}
	if err := r.api(ctx, "commits/"+(&url.URL{Path: ref}).EscapedPath(), &c); err != nil {
		return nil, err
	}
	var l struct {
		Truncated bool `json:"truncated"`
		Tree      []struct {
			Path string `json:"path"`
			Mode string `json:"mode"`
			Type string `json:"type"`
			SHA  string `json:"sha"`
			Size int64  `json:"size"`
		} `json:"tree"`
	}
	if err := r.api(ctx, "git/trees/"+c.Commit.Tree.SHA+"?recursive=1", &l); err != nil {
		return nil, err
	}
	subject, _, _ := strings.Cut(c.Commit.Message, "\n")
	t := &gitTree{Repo: r.String(), Ref: ref, Commit: c.SHA, Subject: subject, Files: map[string]gitFile{}}
	for _, f := range l.Tree {
		// a directory is there because of its files, and a submodule (commit) is
		// an empty one without --recursive
		if f.Type == "blob" && filepath.IsLocal(f.Path) {
			t.Files[f.Path] = gitFile{SHA: f.SHA, Mode: f.Mode, Size: f.Size}
		}
	}
	if l.Truncated || len(t.Files) > maxGitTree {
		return nil, fmt.Errorf("%s has more files than fit in the tab (%d)", r, maxGitTree)
	}
	return t, nil
}

func (r githubRepo) api(ctx context.Context, p string, v any) error {
	resp, err := gitGet(ctx, fmt.Sprintf("%s/repos/%s/%s/%s", githubAPI, r.owner, r.name, p))
	if err != nil {
		return fmt.Errorf("unable to access '%s/': %w", r, err)
	}
	defer resp.Body.Close()
	switch resp.StatusCode {
	case http.StatusOK:
		return json.NewDecoder(resp.Body).Decode(v)
	case http.StatusNotFound:
		return fmt.Errorf("repository '%s/' not found (or it is private)", r)
	case http.StatusConflict:
		return fmt.Errorf("repository '%s/' is empty", r)
	case http.StatusUnprocessableEntity:
		return errNoRef
	case http.StatusForbidden, http.StatusTooManyRequests:
		// without a login, 60 requests per hour and address
		if reset, err := strconv.ParseInt(resp.Header.Get("X-RateLimit-Reset"), 10, 64); err == nil && resp.Header.Get("X-RateLimit-Remaining") == "0" {
			return fmt.Errorf("unable to access '%s/': GitHub answers again at %s, it had too many requests from your address", r, time.Unix(reset, 0).Format("15:04"))
		}
	}
	return fmt.Errorf("unable to access '%s/': The requested URL returned error: %d", r, resp.StatusCode)
}

func gitGet(ctx context.Context, u string) (*http.Response, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
	if err != nil {
		return nil, err
	}
	return http.DefaultClient.Do(req)
}

// urls are the places of a file: GitHub, and a mirror for the time when GitHub
// has had enough requests.
func (t *gitTree) urls(name string) []string {
	repo := strings.TrimPrefix(t.Repo, "https://github.com/")
	p := (&url.URL{Path: "/" + name}).EscapedPath()
	return []string{githubRaw + "/" + repo + "/" + t.Commit + p, "https://cdn.jsdelivr.net/gh/" + repo + "@" + t.Commit + p}
}

// conflict says that files have changes that update would overwrite.
type conflict []string

func (c conflict) Error() string { return "local changes in " + strings.Join(c, ", ") }

// update makes the files in dir, which come from old, the ones of t. Files that
// are the same in both stay as they are, with local changes, as in git.
func (t *gitTree) update(ctx context.Context, dir string, old *gitTree) error {
	jsFS := js.Global().Get("fs")
	var changed, gone []string
	for name, f := range t.Files {
		if old.Files[name] != (gitFile{SHA: f.SHA, Mode: f.Mode}) {
			changed = append(changed, name)
		}
	}
	for name := range old.Files {
		if _, ok := t.Files[name]; !ok {
			gone = append(gone, name)
		}
	}
	var local conflict
	for _, name := range slices.Concat(changed, gone) {
		p := filepath.Join(dir, name)
		if st, err := os.Lstat(p); err != nil || !st.IsDir() && jsFS.Call("isRemote", p).Bool() {
			continue
		}
		if sha, err := blobSHA(p); err != nil || sha != old.Files[name].SHA && sha != t.Files[name].SHA {
			local = append(local, name)
		}
	}
	if len(local) > 0 {
		slices.Sort(local)
		return local
	}
	for _, name := range gone {
		os.Remove(filepath.Join(dir, name))
		for d := path.Dir(name); d != "." && os.Remove(filepath.Join(dir, d)) == nil; d = path.Dir(d) {
		}
	}

	type remote struct {
		Path   string   `json:"path"`
		Mode   uint32   `json:"mode"`
		Size   int64    `json:"size"`
		Remote []string `json:"remote"`
	}
	list := []remote{} // not null in JSON
	links := map[string]string{}
	for _, name := range changed {
		f := t.Files[name]
		mode, err := strconv.ParseUint(f.Mode, 8, 32)
		if err != nil {
			return fmt.Errorf("%s: mode %q", name, f.Mode)
		}
		if f.Mode == "120000" {
			links[name] = t.urls(name)[0]
			continue
		}
		list = append(list, remote{name, uint32(mode & 0o777), f.Size, t.urls(name)})
	}
	b, err := json.Marshal(list)
	if err != nil {
		return err
	}
	jsFS.Call("placeRemote", dir, js.Global().Get("JSON").Call("parse", string(b)))
	return symlinks(ctx, dir, links)
}

// symlinks makes the links of a repository: the content of a link is its target.
func symlinks(ctx context.Context, dir string, links map[string]string) error {
	var wg sync.WaitGroup
	errs, slots := make(chan error, len(links)), make(chan struct{}, 16)
	for name, u := range links {
		wg.Go(func() {
			slots <- struct{}{}
			defer func() { <-slots }()
			errs <- func() error {
				resp, err := gitGet(ctx, u)
				if err != nil {
					return err
				}
				defer resp.Body.Close()
				target, err := io.ReadAll(io.LimitReader(resp.Body, 4096))
				if err != nil {
					return err
				}
				if resp.StatusCode != http.StatusOK {
					return fmt.Errorf("%s: HTTP %d", u, resp.StatusCode)
				}
				p := filepath.Join(dir, name)
				if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
					return err
				}
				os.Remove(p)
				return os.Symlink(string(target), p)
			}()
		})
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		if err != nil {
			return err
		}
	}
	return nil
}

// blobSHA is the name that git has for the content of a file.
func blobSHA(p string) (string, error) {
	st, err := os.Lstat(p)
	if err != nil {
		return "", err
	}
	var b []byte
	if st.Mode()&fs.ModeSymlink != 0 {
		var target string
		target, err = os.Readlink(p)
		b = []byte(target)
	} else {
		b, err = os.ReadFile(p)
	}
	if err != nil {
		return "", err
	}
	return fmt.Sprintf("%x", sha1.Sum(append(fmt.Appendf(nil, "blob %d\x00", len(b)), b...))), nil // #nosec G401
}

// save writes what a clone has to remember to its .git.
func (t *gitTree) save(dir string) error {
	b, err := json.Marshal(t)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Join(dir, ".git"), 0o755); err != nil {
		return err
	}
	return errors.Join(
		os.WriteFile(filepath.Join(dir, gitState), b, 0o644),
		os.WriteFile(filepath.Join(dir, ".git/HEAD"), []byte(t.Commit+"\n"), 0o644),
		os.WriteFile(filepath.Join(dir, ".git/config"), []byte("[remote \"origin\"]\n\turl = "+t.Repo+"\n"), 0o644))
}

// gitClone finds the clone that dir is in.
func gitClone(dir string) (string, *gitTree, error) {
	for d := dir; ; d = filepath.Dir(d) {
		b, err := os.ReadFile(filepath.Join(d, gitState))
		if err == nil {
			t := &gitTree{}
			return d, t, json.Unmarshal(b, t)
		}
		if d == filepath.Dir(d) {
			return "", nil, errors.New("not a git repository (or any of the parent directories): .git")
		}
	}
}

const gitUsage = `usage: git [-C <directory>] <command>

   clone      Copy a public repository of GitHub into a new directory:
              git clone [-b <branch or tag>] <repository> [<directory>]
   checkout   Take the files of another branch, tag or commit (also: switch)
   pull       Take the newest files of the branch

The tab reads the files from GitHub when something opens them. It has no
history and no commits, and it cannot push.
`

func gitCmd(ctx context.Context, hc interp.HandlerContext, args []string, _ interp.ExecHandlerFunc) error {
	for len(args) > 1 && args[0] == "-C" {
		hc.Dir, args = abs(hc, args[1]), args[2:]
	}
	if len(args) == 0 {
		fmt.Fprint(hc.Stdout, gitUsage)
		return interp.ExitStatus(1)
	}
	var err error
	switch args[0] {
	case "clone":
		err = gitCloneCmd(ctx, hc, args[1:])
	case "checkout", "switch":
		o, refs, bad := opts("git "+args[0], args[1:], "qdf", map[string]string{"quiet": "q", "detach": "d", "force": "f"})
		if bad != nil || len(refs) != 1 || has(o, "f") {
			return fail(hc, 129, "usage: git %s [-q] <branch, tag or commit>", args[0])
		}
		err = gitUpdate(ctx, hc, args[0], refs[0], has(o, "q"))
	case "pull", "fetch":
		o, rest, bad := opts("git "+args[0], args[1:], "qrt", map[string]string{"quiet": "q", "rebase": "r", "ff-only": "r", "tags": "t"})
		if bad != nil || len(rest) > 2 {
			return fail(hc, 129, "usage: git %s [-q]", args[0])
		}
		if args[0] == "fetch" {
			return nil // checkout asks GitHub anyway
		}
		ref := ""
		if len(rest) == 2 {
			ref = rest[1]
		}
		err = gitUpdate(ctx, hc, "pull", ref, has(o, "q"))
	case "version", "--version":
		fmt.Fprintln(hc.Stdout, "git version 2.0.0 (tabernetes)")
	case "help", "--help", "-h":
		fmt.Fprint(hc.Stdout, gitUsage)
	default:
		return fail(hc, 1, "git: '%s' is not a git command of the tab. See 'git help'.", args[0])
	}
	if _, said := interp.IsExitStatus(err); err == nil || said {
		return err
	}
	return fail(hc, 128, "fatal: %v", err)
}

func gitCloneCmd(ctx context.Context, hc interp.HandlerContext, args []string) error {
	o, rest, err := opts("git clone", args, "b:d:qsj:c:o:r", map[string]string{
		"branch": "b", "depth": "d", "quiet": "q", "single-branch": "s", "no-single-branch": "s", "no-tags": "s", "progress": "s", "verbose": "s",
		"jobs": "j", "config": "c", "filter": "o", "recursive": "r", "recurse-submodules": "r", "shallow-submodules": "s",
	})
	if err != nil {
		return err
	}
	if len(rest) == 0 || len(rest) > 2 {
		return errors.New("You must specify a repository to clone.") //nolint:staticcheck // the words of git
	}
	r, err := parseGitURL(rest[0])
	if err != nil {
		return err
	}
	name := r.name
	if len(rest) == 2 {
		name = rest[1]
	}
	dir := abs(hc, name)
	if l, err := os.ReadDir(dir); err == nil && len(l) > 0 || err != nil && !errors.Is(err, fs.ErrNotExist) {
		return fmt.Errorf("destination path '%s' already exists and is not an empty directory.", name)
	}
	if !has(o, "q") {
		fmt.Fprintf(hc.Stderr, "Cloning into '%s'...\n", name)
	}
	t, err := r.tree(ctx, cmp.Or(o["b"], "HEAD"))
	if errors.Is(err, errNoRef) {
		return fmt.Errorf("Remote branch %s not found in upstream origin", o["b"])
	}
	if err != nil {
		return err
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	if err := t.update(ctx, dir, &gitTree{}); err != nil {
		os.RemoveAll(dir)
		return err
	}
	if _, ok := t.Files[".gitmodules"]; ok && has(o, "r") {
		fmt.Fprintln(hc.Stderr, "warning: the submodules stay empty")
	}
	return t.save(dir)
}

// gitUpdate is git checkout, or git pull without a ref.
func gitUpdate(ctx context.Context, hc interp.HandlerContext, cmd, ref string, quiet bool) error {
	dir, old, err := gitClone(hc.Dir)
	if err != nil {
		return err
	}
	r, err := parseGitURL(old.Repo)
	if err != nil {
		return err
	}
	// origin/main is main
	t, err := r.tree(ctx, cmp.Or(strings.TrimPrefix(ref, "origin/"), old.Ref))
	if errors.Is(err, errNoRef) {
		return fail(hc, 1, "error: pathspec '%s' did not match any file(s) known to git", ref)
	}
	if err != nil {
		return err
	}
	err = t.update(ctx, dir, old)
	if c := (conflict)(nil); errors.As(err, &c) {
		what := map[bool]string{true: "merge", false: "checkout"}[cmd == "pull"]
		return fail(hc, 1, "error: Your local changes to the following files would be overwritten by %s:\n\t%s\nAborting", what, strings.Join(c, "\n\t"))
	}
	if err != nil {
		return err
	}
	switch {
	case quiet:
	case cmd != "pull":
		fmt.Fprintf(hc.Stderr, "HEAD is now at %.7s %s\n", t.Commit, t.Subject)
	case t.Commit == old.Commit:
		fmt.Fprintln(hc.Stdout, "Already up to date.")
	default:
		fmt.Fprintf(hc.Stdout, "Updating %.7s..%.7s\nFast-forward\n", old.Commit, t.Commit)
		for _, name := range slices.Sorted(maps.Keys(t.Files)) {
			if old.Files[name].SHA != t.Files[name].SHA {
				fmt.Fprintf(hc.Stdout, " %s\n", name)
			}
		}
	}
	return t.save(dir)
}
