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
	mux.HandleFunc("/login", func(w http.ResponseWriter, r *http.Request) {
		http.SetCookie(w, &http.Cookie{Name: "session", Value: "s1", Path: "/", HttpOnly: true})
		http.SetCookie(w, &http.Cookie{Name: "deep", Value: "d", Path: "/deep"})
	})
	mux.HandleFunc("/me", func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprintf(w, "%q %q %s\n", r.Header["Cookie"], r.Referer(), r.Header.Get("Authorization"))
	})
	mux.HandleFunc("/query", func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprintf(w, "%s %q %q\n", r.Method, r.URL.RawQuery, r.FormValue("query"))
	})
	mux.HandleFunc("/upload", func(w http.ResponseWriter, r *http.Request) {
		if err := r.ParseMultipartForm(1 << 20); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		f, h, err := r.FormFile("file")
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		b, _ := io.ReadAll(f)
		fmt.Fprintf(w, "%q %s %s %q\n", r.FormValue("a"), h.Filename, h.Header.Get("Content-Type"), b)
	})
	tries := 0
	mux.HandleFunc("/busy", func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		if tries++; tries < 3 {
			http.Error(w, "busy", http.StatusServiceUnavailable)
		} else {
			fmt.Fprintf(w, "%s\n", b)
		}
	})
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
		{"curl -c jar localhost:8099/login && curl -b jar -e http://a/ localhost:8099/me; grep -c HttpOnly_localhost jar; rm jar",
			"[\"session=s1\"] \"http://a/\" \n1\n", 0},
		{"curl -b 'a=1; b=2' --cookie c=3 --oauth2-bearer t localhost:8099/me", "[\"a=1; b=2; c=3\"] \"\" Bearer t\n", 0},
		{"curl -sL -b none localhost:8099/login localhost:8099/me", "[\"session=s1\"] \"\" \n", 0},
		{"curl -G localhost:8099/query?x=1 --data-urlencode 'query=up{job=\"a b\"}'", "GET \"x=1&query=up%7Bjob%3D%22a+b%22%7D\" \"up{job=\\\"a b\\\"}\"\n", 0},
		{"echo hi > up.txt; curl -F 'a=b;c' -F file=@up.txt localhost:8099/upload; curl -F 'file=<up.txt;filename=x;type=a/b' localhost:8099/upload; rm up.txt",
			"\"b;c\" up.txt text/plain \"hi\\n\"\n\"\" x a/b \"hi\\n\"\n", 0},
		{"curl -sS --compressed --retry 5 --retry-delay 0.01 -d x localhost:8099/busy",
			"Warning: Problem: HTTP error. Will retry in 0.01 seconds. 5 retries left.\nWarning: Problem: HTTP error. Will retry in 0.01 seconds. 4 retries left.\nx\n", 0},
		{"curl -sS --retry 1 --retry-connrefused --retry-delay 0.01 localhost:8098 2>&1 | sed s/after.*//; curl -s --fail-with-body localhost:8099/none",
			"Warning: Problem: connection refused. Will retry in 0.01 seconds. 1 retry left.\ncurl: (7) Failed to connect to localhost port 8098 \n404 page not found\n", 22},
		{"curl -sD - -o /dev/null localhost:8099/old | head -1", "HTTP/1.1 302 Found\r\n", 0},
		{"curl -d a=1 -F b=2 localhost:8099/echo", "curl: you can only select one HTTP request method\n", 2},
	} {
		if got, code := sh(t, tc.script); got != tc.want || code != tc.code {
			t.Errorf("%s: %q (exit %d), want %q (%d)", tc.script, got, code, tc.want, tc.code)
		}
	}
}
