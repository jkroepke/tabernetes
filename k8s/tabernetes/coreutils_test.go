package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"maps"
	"net"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"syscall/js"
	"testing"
	"time"

	"k8s.io/component-base/version"
	"mvdan.cc/sh/v3/interp"
	"mvdan.cc/sh/v3/syntax"
)

// sh runs script with the coreutils in a temporary directory and returns the
// combined output and the exit status.
func sh(t *testing.T, script string) (string, int) {
	t.Helper()
	var out bytes.Buffer
	var self interp.ExecHandlerFunc
	handler := func(next interp.ExecHandlerFunc) interp.ExecHandlerFunc {
		self = func(ctx context.Context, args []string) error {
			hc := interp.HandlerCtx(ctx)
			if u := coreutils[args[0]]; u != nil {
				return u(ctx, hc, args[1:], self)
			}
			if interp.IsBuiltin(args[0]) { // through xargs or env
				return runBuiltin(ctx, hc, args)
			}
			if strings.Contains(args[0], "/") {
				return runFile(ctx, hc, args, self)
			}
			if args[0] == "helm" {
				return new(shell).helm(ctx, hc, args[1:])
			}
			return next(ctx, args)
		}
		return self
	}
	r, err := interp.New(interp.StdIO(strings.NewReader(""), &out, &out), interp.Dir(t.TempDir()),
		interp.CallHandler(renameCall), interp.OpenHandler(openHandler), interp.ProcSubstHandler(procSubst), interp.ExecHandlers(handler))
	if err != nil {
		t.Fatal(err)
	}
	f, err := syntax.NewParser().Parse(strings.NewReader(script), "")
	if err != nil {
		t.Fatal(err)
	}
	err = r.Run(context.Background(), f)
	code := 0
	if st, ok := errors.AsType[interp.ExitStatus](err); ok {
		code = int(st)
	} else if err != nil {
		t.Fatalf("%s: %v", script, err)
	}
	return out.String(), code
}

// A command that panics must not take the control plane with it.
func TestSurvive(t *testing.T) {
	var out bytes.Buffer
	run := func() (err error) {
		defer survive(&out, "jq", &err)
		panic("oops")
	}
	if st, ok := errors.AsType[interp.ExitStatus](run()); !ok || st != 2 || out.String() != "jq panicked: oops\n" {
		t.Errorf("exit status %d, output %q", st, out.String())
	}
}

func TestCoreutils(t *testing.T) {
	for _, tc := range []struct{ script, want string }{
		{"seq 3", "1\n2\n3\n"},
		{"seq 3 | wc -l", "3\n"},
		{"printf 'a b  c\\nd\\te\\n\\nlast' | wc", "3 6 16\n"},
		{"seq 100000 | wc -c", "588895\n"},
		{"seq 100000 | wc -w", "100000\n"},
		{"seq 10 | head -3", "1\n2\n3\n"},
		{"seq 10 | head -n 2", "1\n2\n"},
		{"seq 10 | tail -2", "9\n10\n"},
		{"printf 'b\\na\\nb\\n' | sort | uniq", "a\nb\n"},
		{"printf 'b\\na\\nb\\n' | sort | uniq -c", "      1 a\n      2 b\n"},
		{"printf 'Running\\nPending\\nRunning\\n' | grep -c Running", "2\n"},
		{"printf 'Running\\nPending\\n' | grep -v Running", "Pending\n"},
		{"echo a,b,c | cut -d, -f2", "b\n"},
		{"printf 'a,b,c\nx\n' | cut -d, -f1,3- -s", "a,c\n"},
		{"printf 'Zürich\nab\n' | cut -c 2-3", "ür\nb\n"},
		{"echo abcdef | cut -c1,4-", "adef\n"},
		{"echo hello | tr a-z A-Z", "HELLO\n"},
		{"echo -n tabernetes | base64", "dGFiZXJuZXRlcw==\n"},
		{"echo dGFiZXJuZXRlcw== | base64 -d", "tabernetes"},
		{"echo hi | tee f >/dev/null; cat f", "hi\n"},
		{"mkdir -p a/b && touch a/b/c && ls a/b", "c\n"},
		{"touch x && rm x && ls", ""},
		{"echo x >y; cat <(echo a; cat y; echo b) <(echo c)", "a\nx\nb\nc\n"},
		{"source <(echo 'f() { echo $1; }'); f x", "x\n"},
		{"wc -l < <(seq 5000)", "5000\n"},
		{"diff <(seq 3) <(seq 3) && echo same", "same\n"},
		{"bash -c 'cat <(echo a)'", "a\n"},
		{"mkdir -p c/t; touch c/a c/t/b; tree c; tree -L 1 --noreport c; tree -d c", "c\n├── a\n└── t\n    └── b\n\n2 directories, 2 files\nc\n├── a\n└── t\nc\n└── t\n\n2 directories\n"},
		{"printf 'k8s:enc:aescbc\\0abc' | hexdump -C", "00000000  6b 38 73 3a 65 6e 63 3a  61 65 73 63 62 63 00 61  |k8s:enc:aescbc.a|\n00000010  62 63                                             |bc|\n00000012\n"},
		{"printf abc | hexdump", "0000000 6261 0063                              \n0000003\n"},
		{"printf 'abcdefghijklmnopqr' | xxd; printf abc | xxd -p; echo 616263 | xxd -r -p; printf abc | xxd | xxd -r", "00000000: 6162 6364 6566 6768 696a 6b6c 6d6e 6f70  abcdefghijklmnop\n00000010: 7172                                     qr\n616263\nabcabc"},
		{"sleep 100 & p=$!; kill -0 $p && echo runs; kill $p; wait $p; echo $?", "runs\n143\n"},
		{"echo a >/dev/null; head -c 5 /dev/urandom | wc -c", "5\n"},
		{"sudo -E A=1 env | grep '^A='; sudo -u root id -un; id", "A=1\nroot\nuid=0(root) gid=0(root) groups=0(root)\n"},
	} {
		t.Run(tc.script, func(t *testing.T) {
			got, code := sh(t, tc.script)
			if code != 0 || got != tc.want {
				t.Errorf("got %q (exit %d), want %q", got, code, tc.want)
			}
		})
	}
}

func TestCoreutilsErrors(t *testing.T) {
	for _, script := range []string{
		"cat missing",
		"head --nope",
		"wget",
		"cut -c0",
		"cut -c1 -f1",
		"curl",
		"curl --nope localhost",
		"curl -H",
		"wget ftp://example.com",
		"wget -O a -O",
	} {
		if out, code := sh(t, script); code == 0 {
			t.Errorf("%s: exit 0, output %q", script, out)
		}
	}
}

func TestOpts(t *testing.T) {
	long := map[string]string{"lines": "n", "verbose": "v"}
	for _, tc := range []struct {
		args []string
		spec string
		want map[string]string
		rest []string
	}{
		{[]string{"-n5", "f"}, "n:v", map[string]string{"n": "5"}, []string{"f"}},
		{[]string{"-n", "5", "f"}, "n:v", map[string]string{"n": "5"}, []string{"f"}},
		{[]string{"-vn5"}, "n:v", map[string]string{"v": "", "n": "5"}, nil},
		{[]string{"--lines=7", "-"}, "n:v", map[string]string{"n": "7"}, []string{"-"}},
		{[]string{"--lines", "7"}, "n:v", map[string]string{"n": "7"}, nil},
		{[]string{"-5", "f"}, "n:#", map[string]string{"#": "5"}, []string{"f"}},
		{[]string{"f", "-v", "g", "-n1"}, "n:v", map[string]string{"v": "", "n": "1"}, []string{"f", "g"}},
		{[]string{"-n1", "-n", "2"}, "n::v", map[string]string{"n": "1\n2"}, nil},
		{[]string{"--", "-v"}, "n:v", map[string]string{}, []string{"-v"}},
	} {
		o, rest, err := opts("t", tc.args, tc.spec, long)
		if err != nil || !maps.Equal(o, tc.want) || !slices.Equal(rest, tc.rest) {
			t.Errorf("opts(%q, %q) = %v, %q, %v; want %v, %q", tc.args, tc.spec, o, rest, err, tc.want, tc.rest)
		}
	}
	for _, args := range [][]string{{"-x"}, {"--nope"}, {"-n"}, {"--lines"}} {
		if _, _, err := opts("t", args, "n:v", long); err == nil {
			t.Errorf("opts(%q): no error", args)
		}
	}
}

// What this shell does in another way than GNU, on purpose.
func TestTools(t *testing.T) {
	for _, tc := range []struct{ script, want string }{
		{"echo '{\"b\":1,\"a\":2}' | jq -c .", "{\"a\":2,\"b\":1}\n"}, // gojq sorts the keys
		{"command -v sed; type awk", "/usr/bin/sed\nawk is /usr/bin/awk\n"},
		{"which jq sh", "/usr/bin/jq\n/usr/bin/sh\n"},
		{"/bin/echo a | /usr/bin/tr a b", "b\n"},
		{"whoami; hostname", "root\ntabernetes\n"},
		{"sh nofile; echo $?", "sh: nofile: No such file or directory\n127\n"},
		{"./nofile; echo $?", "./nofile: No such file or directory\n127\n"},
		{"echo > f; ./f; echo $?", "./f: permission denied (chmod +x ./f, or sh ./f)\n126\n"},
		{"yes a | head -2", "a\na\n"},
	} {
		t.Run(tc.script, func(t *testing.T) {
			if got, _ := sh(t, tc.script); got != tc.want {
				t.Errorf("got %q, want %q", got, tc.want)
			}
		})
	}
}

func TestParseDate(t *testing.T) {
	now := time.Date(2026, 12, 25, 10, 30, 0, 0, time.UTC)
	for s, want := range map[string]string{
		"now": "2026-12-25T10:30:00Z", "yesterday": "2026-12-24T10:30:00Z", "-1 hour": "2026-12-25T09:30:00Z",
		"1 hour ago": "2026-12-25T09:30:00Z", "+90 minutes": "2026-12-25T12:00:00Z", "tomorrow": "2026-12-26T10:30:00Z",
		"@86400": "1970-01-02T00:00:00Z", "2026-01-31 + 1 day": "2026-02-01T00:00:00Z", "08:15": "2026-12-25T08:15:00Z",
		"2026-12-25T12:00:00+02:00": "2026-12-25T10:00:00Z", "next week": "", "soon": "",
	} {
		got, err := parseDate(s, now)
		if want == "" {
			if err == nil {
				t.Errorf("%q = %v, want an error", s, got)
			}
		} else if err != nil || got.UTC().Format(time.RFC3339) != want {
			t.Errorf("%q = %v, %v, want %s", s, got, err, want)
		}
	}
}

// TestWget has the options of wget in front of and behind the url.
func TestWget(t *testing.T) {
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	go http.Serve(l, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/slow":
			select {
			case <-r.Context().Done():
			case <-time.After(5 * time.Second):
			}
		case "/missing":
			http.NotFound(w, r)
		default:
			b, _ := io.ReadAll(r.Body)
			fmt.Fprintf(w, "%s %s %s%s\n", r.Method, r.Host, r.Header.Get("X-A"), b)
		}
	}))
	a := l.Addr().String()
	for _, tc := range []struct {
		script, want string
		code         int
	}{
		{"wget -qO- " + a, "GET " + a + " \n", 0},
		{"wget " + a + " -q -O -", "GET " + a + " \n", 0},
		{"wget -q --header 'X-A: b' --header 'Host: c' " + a + " -O-", "GET c b\n", 0},
		{"wget -qO- --post-data='x=1' " + a, "POST " + a + " x=1\n", 0},
		{"wget -q -P d/e " + a + "/f && cat d/e/f", "GET " + a + " \n", 0},
		{"wget -nv " + a + "/f 2>&1; cat f", "f saved [21 bytes]\nGET " + a + " \n", 0},
		{"wget --spider --timeout=1 " + a + " 2>&1", "Remote file exists.\n", 0},
		{"wget -q --spider " + a + "/missing 2>&1", "wget: http://" + a + "/missing: 404 Not Found\n", 8},
		{"wget -qO- -T 0.2 " + a + "/slow 2>&1", "wget: download timed out\n", 4},
		{"wget -qO- --timeout=0.2 --tries=1 " + a + "/slow 2>&1", "wget: download timed out\n", 4},
	} {
		want := strings.Replace(tc.want, "[21 bytes]", fmt.Sprintf("[%d bytes]", len("GET "+a+" \n")), 1)
		if got, code := sh(t, tc.script); got != want || code != tc.code {
			t.Errorf("%s\n got %q (exit %d)\nwant %q (exit %d)", tc.script, got, code, want, tc.code)
		}
	}
}

func TestWgetURL(t *testing.T) {
	for raw, want := range map[string]string{
		"localhost:8080":           "http://localhost:8080",
		"localhost/x":              "http://localhost/x",
		"127.0.0.1:80":             "http://127.0.0.1:80",
		"http://localhost:8080":    "http://localhost:8080",
		"jkroepke.de":              "https://jkroepke.de",
		"10.244.0.2":               "http://10.244.0.2",
		"10.96.12.7:8080/x":        "http://10.96.12.7:8080/x",
		"localhost.example.com:80": "https://localhost.example.com:80",
		"raw.githubusercontent.com/kubernetes/website/main/README.md": "https://raw.githubusercontent.com/kubernetes/website/main/README.md",
	} {
		u, err := wgetURL(raw)
		if err != nil || u.String() != want {
			t.Errorf("wgetURL(%q) = %v, %v; want %s", raw, u, err, want)
		}
	}
	for _, raw := range []string{"ftp://example.com", "https://"} {
		if u, err := wgetURL(raw); err == nil {
			t.Errorf("wgetURL(%q) = %v, want an error", raw, u)
		}
	}
}

func TestSameFile(t *testing.T) {
	for raw, want := range map[string]string{
		"https://k8s.io/examples/pods/simple-pod.yaml":                              "https://raw.githubusercontent.com/kubernetes/website/main/content/en/examples/pods/simple-pod.yaml",
		"https://kubernetes.io/examples/application/deployment.yaml":                "https://raw.githubusercontent.com/kubernetes/website/main/content/en/examples/application/deployment.yaml",
		"https://github.com/kubernetes/website/raw/main/README.md":                  "https://raw.githubusercontent.com/kubernetes/website/main/README.md",
		"https://github.com/kubernetes/website/raw/refs/heads/main/a/b%20c.yaml":    "https://raw.githubusercontent.com/kubernetes/website/refs/heads/main/a/b%20c.yaml",
		"https://k8s.io/docs/home/":                                                 "",
		"https://github.com/cert-manager/cert-manager/releases/download/v1/cm.yaml": "",
		"https://github.com/kubernetes/raw":                                         "",
		"https://example.com/examples/x.yaml":                                       "",
	} {
		u, err := url.Parse(raw)
		if err != nil {
			t.Fatal(err)
		}
		got := ""
		if v := sameFile(u); v != nil {
			got = v.String()
		}
		if got != want {
			t.Errorf("sameFile(%s) = %q, want %q", raw, got, want)
		}
	}
}

func TestUname(t *testing.T) {
	kube := "Kubernetes " + version.Get().GitVersion
	for _, tc := range []struct{ script, want string }{
		{"uname", "Tabernetes\n"},
		{"uname -r", "dev\n"},
		{"uname -nm", "tabernetes wasm32\n"},
		{"uname -v", kube + "\n"},
		{"uname -a", "Tabernetes tabernetes dev " + kube + " wasm32 Browser\n"},
		{"uname --kernel-release --operating-system", "dev Browser\n"},
		{"uname -p -i", "unknown unknown\n"},
	} {
		t.Run(tc.script, func(t *testing.T) {
			got, code := sh(t, tc.script)
			if code != 0 || got != tc.want {
				t.Errorf("got %q (exit %d), want %q", got, code, tc.want)
			}
		})
	}
	js.Global().Set("tabernetesVersion", "v1.4.0")
	defer js.Global().Delete("tabernetesVersion")
	if got, _ := sh(t, "uname -r"); got != "1.4.0\n" {
		t.Errorf("uname -r with a release: got %q", got)
	}
	for _, script := range []string{"uname -x", "uname foo"} {
		if out, code := sh(t, script); code == 0 {
			t.Errorf("%s: exit 0, output %q", script, out)
		}
	}
}
