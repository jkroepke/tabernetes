package main

import (
	"fmt"
	"io"
	"net"
	"net/http"
	"reflect"
	"testing"
)

func TestParseCurl(t *testing.T) {
	read := func(name string) ([]byte, error) { return []byte("<" + name + ">\n"), nil }
	o, err := parseCurl([]string{"-sSo", "/dev/null", "http://a", "-w%{http_code}", "-H", "Host: web", "--header", "X-A: 1", "-d", "a=1", "-d@f", "--data-binary", "@g", "-X", "PUT", "--resolve", "web:443:10.0.2.1", "-m", "1.5", "b"}, read)
	if err != nil {
		t.Fatal(err)
	}
	if !o.silent || !o.showError || o.output != "/dev/null" || o.writeOut != "%{http_code}" || o.method != "PUT" || o.maxTime.Milliseconds() != 1500 ||
		!reflect.DeepEqual(o.urls, []string{"http://a", "b"}) || !reflect.DeepEqual(o.headers, []string{"Host: web", "X-A: 1"}) ||
		string(o.data) != "a=1&<f>&<g>\n" || o.resolve["web:443"] != "10.0.2.1:443" {
		t.Errorf("%+v, data %q", o, o.data)
	}
}

// The tests run in Wasm like the shell: the network is inside the process.
func TestCurl(t *testing.T) {
	l, err := net.Listen("tcp", "127.0.0.1:8099")
	if err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/echo", func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		fmt.Fprintf(w, "%s %s %s %q\n", r.Method, r.Host, r.Header.Get("Content-Type"), b)
	})
	mux.HandleFunc("/old", func(w http.ResponseWriter, r *http.Request) { http.Redirect(w, r, "/new", http.StatusFound) })
	mux.HandleFunc("/new", func(w http.ResponseWriter, r *http.Request) { io.WriteString(w, "new\n") })
	srv := &http.Server{Handler: mux}
	go srv.Serve(l)
	defer srv.Close()
	for _, tc := range []struct {
		script, want string
		code         int
	}{
		{"curl localhost:8099/new", "new\n", 0},
		{"curl -s -o /dev/null -w '%{http_code}\\n' localhost:8099/none", "404\n", 0},
		{"curl -sf localhost:8099/none", "", 22},
		{"curl -f localhost:8099/none", "curl: (22) The requested URL returned error: 404\n", 22},
		{"curl -s localhost:8099/old -o /dev/null -w '%{http_code} %{redirect_url}'", "302 /new", 0},
		{"curl -sL http://127.0.0.1:8099/old", "new\n", 0},
		{"curl -H 'Host: web.example.com' localhost:8099/echo", "GET web.example.com  \"\"\n", 0},
		{"curl -d a=1 -d b=2 localhost:8099/echo", "POST localhost:8099 application/x-www-form-urlencoded \"a=1&b=2\"\n", 0},
		{"echo '{}' | curl -X PATCH --json @- localhost:8099/echo", "PATCH localhost:8099 application/json \"{}\\n\"\n", 0},
		{"curl --resolve web.example.com:8099:127.0.0.1 http://web.example.com:8099/new", "new\n", 0},
		{"curl -s localhost:8098", "", 7},
		{"curl http://:8099/new", "curl: (3) URL rejected: No host part in the URL\n", 3},
		{"curl -s -w '%{http_code}' localhost:8098", "000", 7},
	} {
		if got, code := sh(t, tc.script); got != tc.want || code != tc.code {
			t.Errorf("%s: %q (exit %d), want %q (%d)", tc.script, got, code, tc.want, tc.code)
		}
	}
}
