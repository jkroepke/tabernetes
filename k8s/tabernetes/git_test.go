package main

import (
	"archive/tar"
	"compress/gzip"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"syscall/js"
	"testing"

	"sigs.k8s.io/kustomize/kyaml/filesys"
)

func TestParseGitURL(t *testing.T) {
	for url, want := range map[string]string{
		"https://github.com/kubernetes/examples":         "https://github.com/kubernetes/examples",
		"https://github.com/kubernetes/examples.git":     "https://github.com/kubernetes/examples",
		"https://github.com/argoproj/argo-cd.git/":       "https://github.com/argoproj/argo-cd",
		"git@github.com:jkroepke/jkroepke.github.io.git": "https://github.com/jkroepke/jkroepke.github.io",
		"ssh://git@github.com/a/b":                       "https://github.com/a/b",
		"github.com/a/b":                                 "https://github.com/a/b",
		"https://gitlab.com/a/b":                         "",
		"https://github.com/a":                           "",
		"https://github.com.example.com/a/b":             "",
	} {
		r, err := parseGitURL(url)
		if got := r.String(); err == nil && got != want || err != nil && want != "" {
			t.Errorf("%s: %s, %v; want %q", url, got, err, want)
		}
	}
}

// fakeGitHub serves the commits ref -> files of the repository o/r, and gives
// the fs of Node.js what fs.ts has for the files of a clone.
func fakeGitHub(t *testing.T, commits map[string]map[string]string) {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:8098")
	if err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/repos/o/r/commits/{ref...}", func(w http.ResponseWriter, r *http.Request) {
		ref := r.PathValue("ref")
		if ref == "HEAD" {
			ref = "main"
		}
		if commits[ref] == nil {
			http.Error(w, `{"message": "No commit found for SHA: `+ref+`"}`, http.StatusUnprocessableEntity)
			return
		}
		fmt.Fprintf(w, `{"sha": "%s", "commit": {"message": "about %s\n\nmore", "tree": {"sha": "%s"}}}`, ref, ref, ref)
	})
	mux.HandleFunc("/repos/o/r/git/trees/{ref}", func(w http.ResponseWriter, r *http.Request) {
		tree := []map[string]any{{"path": "k8s", "type": "tree", "mode": "040000"}}
		for name, content := range commits[r.PathValue("ref")] {
			mode, name := "100644", name
			if n, ok := strings.CutSuffix(name, "@"); ok {
				mode, name = "120000", n
			}
			p := filepath.Join(t.TempDir(), "blob")
			os.WriteFile(p, []byte(content), 0o644)
			sha, _ := blobSHA(p)
			tree = append(tree, map[string]any{"path": name, "type": "blob", "mode": mode, "sha": sha, "size": len(content)})
		}
		json.NewEncoder(w).Encode(map[string]any{"tree": tree})
	})
	mux.HandleFunc("/repos/o/busy/", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-RateLimit-Remaining", "0")
		w.Header().Set("X-RateLimit-Reset", "1800000000")
		w.WriteHeader(http.StatusForbidden)
	})
	mux.HandleFunc("/repos/o/limit/", func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusTooManyRequests) })
	mux.HandleFunc("/repos/o/gone/", func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusTooManyRequests) })
	// a server of outgoing.git, with a login
	mux.HandleFunc("/git/github.com/o/{repo}/tar.gz/{ref...}", func(w http.ResponseWriter, r *http.Request) {
		if user, password, _ := r.BasicAuth(); user != "user" || password != "p@ss" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		ref := r.PathValue("ref")
		if ref == "HEAD" {
			ref = "main"
		}
		if r.PathValue("repo") != "limit" || commits[ref] == nil {
			w.WriteHeader(http.StatusUnprocessableEntity)
			return
		}
		z := gzip.NewWriter(w)
		a := tar.NewWriter(z)
		commit := (fmt.Sprintf("%x", ref) + strings.Repeat("0", 40))[:40]
		a.WriteHeader(&tar.Header{Typeflag: tar.TypeXGlobalHeader, Name: "pax_global_header", PAXRecords: map[string]string{"comment": commit}})
		a.WriteHeader(&tar.Header{Typeflag: tar.TypeDir, Name: "limit-1/", Mode: 0o775})
		for name, content := range commits[ref] {
			if n, ok := strings.CutSuffix(name, "@"); ok {
				a.WriteHeader(&tar.Header{Typeflag: tar.TypeSymlink, Name: "limit-1/" + n, Linkname: content, Mode: 0o777})
				continue
			}
			mode := int64(0o664)
			if strings.HasSuffix(name, ".sh") {
				mode = 0o775
			}
			a.WriteHeader(&tar.Header{Typeflag: tar.TypeReg, Name: "limit-1/" + name, Size: int64(len(content)), Mode: mode})
			a.Write([]byte(content))
		}
		a.WriteHeader(&tar.Header{Typeflag: tar.TypeReg, Name: "limit-1/../../evil", Mode: 0o644})
		a.Close()
		z.Close()
	})
	mux.HandleFunc("/raw/o/r/{ref}/{path...}", func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprint(w, commits[r.PathValue("ref")][r.PathValue("path")+"@"])
	})
	srv := &http.Server{Handler: mux}
	go srv.Serve(l)
	oldAPI, oldRaw, oldTransport := githubAPI, githubRaw, http.DefaultClient.Transport
	githubAPI, githubRaw = "http://127.0.0.1:8098", "http://127.0.0.1:8098/raw"
	http.DefaultClient.Transport = &http.Transport{DialContext: dialLocal}

	jsFS := js.Global().Get("fs")
	place := js.FuncOf(func(_ js.Value, a []js.Value) any {
		mkdir := js.Global().Get("Object").New()
		mkdir.Set("recursive", true)
		for i := range a[1].Length() {
			f := a[1].Index(i)
			ref, name, _ := strings.Cut(strings.TrimPrefix(f.Get("remote").String(), githubRaw+"/o/r/"), "/")
			p := a[0].String() + "/" + f.Get("path").String()
			jsFS.Call("mkdirSync", filepath.Dir(p), mkdir)
			jsFS.Call("writeFileSync", p, commits[ref][name])
		}
		return nil
	})
	isRemote := js.FuncOf(func(js.Value, []js.Value) any { return false })
	jsFS.Set("placeRemote", place)
	jsFS.Set("isRemote", isRemote)
	t.Cleanup(func() {
		srv.Close()
		githubAPI, githubRaw, http.DefaultClient.Transport = oldAPI, oldRaw, oldTransport
		jsFS.Delete("placeRemote")
		jsFS.Delete("isRemote")
		place.Release()
		isRemote.Release()
	})
}

func TestGit(t *testing.T) {
	commits := map[string]map[string]string{
		"main": {"README.md": "read me\n", "k8s/web.yaml": "web 2\n", "k8s/new.yaml": "new\n", "link@": "k8s/web.yaml"},
		"v1":   {"README.md": "read me\n", "k8s/web.yaml": "web 1\n", "old/gone.yaml": "gone\n"},
		"dev":  {"README.md": "read me\n", "k8s/web.yaml": "web 3\n"},
	}
	fakeGitHub(t, commits)
	const clone = "git clone -q https://github.com/o/r && cd r && "
	for _, c := range []struct {
		script, want string
		code         int
	}{
		{"git clone https://github.com/o/r.git; cd r; cat link; ls", "Cloning into 'r'...\nweb 2\nREADME.md\nk8s\nlink\n", 0},
		{"git clone --depth 1 --branch v1 https://github.com/o/r dir; cat dir/k8s/web.yaml", "Cloning into 'dir'...\nweb 1\n", 0},
		{"mkdir r; touch r/x; git clone https://github.com/o/r", "fatal: destination path 'r' already exists and is not an empty directory.\n", 128},
		{"git clone -b nope https://github.com/o/r", "Cloning into 'r'...\nfatal: Remote branch nope not found in upstream origin\n", 128},
		{"git clone https://github.com/o/none", "Cloning into 'none'...\nfatal: repository 'https://github.com/o/none/' not found (or it is private)\n", 128},
		{"git clone -q https://github.com/o/busy 2>&1 | grep -c 'GitHub answers again at'", "1\n", 0},
		{"git clone https://gitlab.com/o/r", "fatal: unable to access 'https://gitlab.com/o/r': the tab reaches public repositories on github.com only\n", 128},
		{clone + "cd k8s && git checkout v1 && cd .. && ls . k8s && cat k8s/web.yaml", "HEAD is now at v1 about v1\n.:\nREADME.md\nk8s\nold\n\nk8s:\nweb.yaml\nweb 1\n", 0},
		{clone + "git checkout -q v1 && git switch -q origin/dev && ls && cat k8s/web.yaml", "README.md\nk8s\nweb 3\n", 0},
		{clone + "git pull", "Already up to date.\n", 0},
		{clone + "echo mine >> README.md && git checkout -q v1 && tail -n 1 README.md", "mine\n", 0},
		{clone + "echo mine > k8s/web.yaml; git checkout v1; cat k8s/web.yaml", "error: Your local changes to the following files would be overwritten by checkout:\n\tk8s/web.yaml\nAborting\nmine\n", 0},
		{clone + "git checkout nope", "error: pathspec 'nope' did not match any file(s) known to git\n", 1},
		{"git pull", "fatal: not a git repository (or any of the parent directories): .git\n", 128},
		{"git push", "git: 'push' is not a git command of the tab. See 'git help'.\n", 1},
	} {
		if got, code := sh(t, c.script); got != c.want || code != c.code {
			t.Errorf("%s\n got %d %q\nwant %d %q", c.script, code, got, c.code, c.want)
		}
	}
}

// When GitHub answers no more, a server of the page has the archive.
func TestGitArchive(t *testing.T) {
	fakeGitHub(t, map[string]map[string]string{
		"main":  {"README.md": "read me\n", "k8s/web.yaml": "web 2\n", "run.sh": "echo ran\n", "link@": "k8s/web.yaml"},
		"f/one": {"README.md": "read me\n", "k8s/web.yaml": "web 1\n", "link": "a file\n"},
	})
	t.Cleanup(func() { gitServers = nil })
	const good = "http://user:p%40ss@127.0.0.1:8098/git"
	const clone = "git clone -q https://github.com/o/limit && cd limit && "
	for _, c := range []struct {
		servers      []string
		script, want string
		code         int
	}{
		{nil, "git clone -q https://github.com/o/limit", "fatal: unable to access 'https://github.com/o/limit/': GitHub answers again later, it had too many requests from your address\n", 128},
		// an older server, and one that refuses
		{[]string{"http://127.0.0.1:8098/old", "http://127.0.0.1:8098/git"}, "git clone -q https://github.com/o/limit 2>&1 | grep -c 'GitHub answers again'", "1\n", 0},
		{[]string{"http://127.0.0.1:8098/old", good}, clone + "ls . k8s && cat link && ./run.sh; ls ..", ".:\nREADME.md\nk8s\nlink\nrun.sh\n\nk8s:\nweb.yaml\nweb 2\nran\nlimit\n", 0},
		{[]string{good}, clone + "git checkout f/one && ls && cat link k8s/web.yaml && git checkout -q main && cat link", "HEAD is now at 662f6f6\nREADME.md\nk8s\nlink\na file\nweb 1\nweb 2\n", 0},
		{[]string{good}, clone + "git pull; echo mine > k8s/web.yaml; git checkout f/one", "Already up to date.\nerror: Your local changes to the following files would be overwritten by checkout:\n\tk8s/web.yaml\nAborting\n", 1},
		{[]string{good}, "git clone -q -b nope https://github.com/o/limit", "fatal: Remote branch nope not found in upstream origin\n", 128},
		{[]string{good}, "git clone -q https://github.com/o/gone", "fatal: repository 'https://github.com/o/gone/' not found (or it is private)\n", 128},
	} {
		gitServers = c.servers
		if got, code := sh(t, c.script); got != c.want || code != c.code {
			t.Errorf("%s\n got %d %q\nwant %d %q", c.script, code, got, c.code, c.want)
		}
	}
	gitServers = []string{good}
	dir, err := filesys.CloneGit("https://github.com/o/limit", "")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(dir)
	if b, err := os.ReadFile(filepath.Join(dir, "k8s/web.yaml")); err != nil || string(b) != "web 2\n" {
		t.Errorf("%q, %v", b, err)
	}
}

// An archive leaves out what .gitattributes marks with export-ignore. A pull must not delete these files.
func TestKeepIgnored(t *testing.T) {
	file := func(s string) gitFile { return gitFile{SHA: blobName([]byte(s)), Mode: "100644"} }
	old := &gitTree{Commit: "1", Files: map[string]gitFile{"a": file("a"), "README.md": file("r"), ".gitattributes": file("x"), "d": file("d")}}
	for _, c := range []struct {
		commit  string
		content map[string][]byte
		want    int
	}{
		{"1", map[string][]byte{"a": nil}, 4},                                                       // the same commit
		{"2", map[string][]byte{"a": nil}, 4},                                                       // .gitattributes is left out too
		{"2", map[string][]byte{"a": nil, ".gitattributes": []byte("/README.md export-ignore")}, 4}, // it says so
		{"2", map[string][]byte{"a": nil, ".gitattributes": []byte("*.go text")}, 2},                // deleted
		{"2", map[string][]byte{"d/new": nil}, 4},                                                   // d is a directory now
		{"2", nil, 0}, // the API has all files
	} {
		n := &gitTree{Commit: c.commit, Files: map[string]gitFile{}, content: c.content}
		for name := range c.content {
			n.Files[name] = file("new")
		}
		n.keepIgnored(old)
		if _, ok := n.Files["d"]; len(n.Files) != c.want || ok && n.dirs()["d"] {
			t.Errorf("%s %q: %d files, want %d", c.commit, c.content, len(n.Files), c.want)
		}
	}
}

func TestUntarBelowLink(t *testing.T) {
	r, w := io.Pipe()
	go func() {
		z := gzip.NewWriter(w)
		a := tar.NewWriter(z)
		a.WriteHeader(&tar.Header{Typeflag: tar.TypeXGlobalHeader, Name: "g", PAXRecords: map[string]string{"comment": strings.Repeat("a", 40)}})
		a.WriteHeader(&tar.Header{Typeflag: tar.TypeSymlink, Name: "r/a", Linkname: "/root"})
		a.WriteHeader(&tar.Header{Typeflag: tar.TypeReg, Name: "r/a/b/x"})
		a.Close()
		z.Close()
		w.Close()
	}()
	if _, err := (githubRepo{"o", "r"}).untar(r, "HEAD"); err == nil {
		t.Error("a file below a link is no error")
	}
}

// kustomize takes a base from GitHub through the same clone.
func TestKustomizeClone(t *testing.T) {
	fakeGitHub(t, map[string]map[string]string{"main": {"base/a.yaml": "a\n"}})
	dir, err := filesys.CloneGit("https://github.com/o/r", "")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(dir)
	if b, err := os.ReadFile(filepath.Join(dir, "base/a.yaml")); err != nil || string(b) != "a\n" {
		t.Errorf("%q, %v", b, err)
	}
}
