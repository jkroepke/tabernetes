package main

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path"
	"sort"
	"strconv"
	"strings"
	"syscall"
	"time"

	"mvdan.cc/sh/v3/interp"
)

// curl with the options of everyday use. Like wget it reaches localhost
// (kubectl port-forward), pods, Services, load balancers and node ports in the
// Wasm, and everything else through the fetch() of the browser, which needs
// CORS and does what it wants with redirects and some headers.

type curlOptions struct {
	silent, showError, fail, include, head, location, insecure, verbose, remoteName bool

	output, method, writeOut, user, agent, cacert string

	headers []string
	data    []byte
	hasData bool
	maxTime time.Duration
	resolve map[string]string // host:port -> address:port
	urls    []string
}

// curlLong are the long names of the options that have a short one.
var curlLong = map[string]string{
	"silent": "s", "show-error": "S", "fail": "f", "include": "i", "show-headers": "i", "head": "I", "location": "L",
	"insecure": "k", "verbose": "v", "remote-name": "O", "output": "o", "request": "X", "write-out": "w", "user": "u",
	"user-agent": "A", "header": "H", "data": "d", "data-ascii": "d", "max-time": "m",
}

// curlValues are the options with a value.
var curlValues = map[string]bool{
	"o": true, "X": true, "w": true, "u": true, "A": true, "H": true, "d": true, "m": true,
	"data-raw": true, "data-binary": true, "json": true, "cacert": true, "resolve": true, "connect-timeout": true, "url": true,
}

// parseCurl reads the arguments. Options and urls come in any order.
func parseCurl(args []string, read func(name string) ([]byte, error)) (*curlOptions, error) {
	o := &curlOptions{resolve: map[string]string{}}
	flags := map[string]*bool{
		"s": &o.silent, "S": &o.showError, "f": &o.fail, "i": &o.include, "I": &o.head, "L": &o.location,
		"k": &o.insecure, "v": &o.verbose, "O": &o.remoteName,
	}
	values := map[string]*string{"o": &o.output, "X": &o.method, "w": &o.writeOut, "u": &o.user, "A": &o.agent, "cacert": &o.cacert}
	set := func(name, v string) error {
		if p := values[name]; p != nil {
			*p = v
			return nil
		}
		switch name {
		case "H":
			o.headers = append(o.headers, v)
		case "url":
			o.urls = append(o.urls, v)
		case "connect-timeout": // a connection in the Wasm is there or it is not
		case "m":
			s, err := strconv.ParseFloat(v, 64)
			if err != nil || s < 0 {
				return fmt.Errorf("option -m: expected a number of seconds, got %q", v)
			}
			o.maxTime = time.Duration(s * float64(time.Second))
		case "resolve": // <host>:<port>:<address>
			f := strings.SplitN(v, ":", 3)
			if len(f) != 3 {
				return fmt.Errorf("option --resolve: expected <host>:<port>:<address>, got %q", v)
			}
			o.resolve[f[0]+":"+f[1]] = net.JoinHostPort(strings.Trim(f[2], "[]"), f[1])
		case "d", "data-raw", "data-binary", "json":
			b := []byte(v)
			if f, ok := strings.CutPrefix(v, "@"); ok && name != "data-raw" {
				var err error
				if b, err = read(f); err != nil {
					return err
				}
				if name == "d" {
					b = bytes.ReplaceAll(bytes.ReplaceAll(b, []byte("\r"), nil), []byte("\n"), nil)
				}
			}
			if o.hasData && name != "json" {
				o.data = append(o.data, '&')
			}
			o.data, o.hasData = append(o.data, b...), true
			if name == "json" {
				o.headers = append([]string{"Content-Type: application/json", "Accept: application/json"}, o.headers...)
			}
		}
		return nil
	}
	for i := 0; i < len(args); i++ {
		a := args[i]
		value := func(name string) (string, error) {
			if i++; i == len(args) {
				return "", fmt.Errorf("option %s: requires parameter", name)
			}
			return args[i], nil
		}
		switch {
		case a == "--" || a == "-" || !strings.HasPrefix(a, "-"):
			if a != "--" {
				o.urls = append(o.urls, a)
			}
		case strings.HasPrefix(a, "--"):
			name := a[2:]
			if s := curlLong[name]; s != "" {
				name = s
			}
			if curlValues[name] {
				v, err := value(a)
				if err == nil {
					err = set(name, v)
				}
				if err != nil {
					return nil, err
				}
			} else if f := flags[name]; f != nil {
				*f = true
			} else {
				return nil, fmt.Errorf("option %s: is unknown", a)
			}
		default:
			for j := 1; j < len(a); j++ {
				name := a[j : j+1]
				if curlValues[name] {
					v := a[j+1:]
					if v == "" {
						var err error
						if v, err = value("-" + name); err != nil {
							return nil, err
						}
					}
					if err := set(name, v); err != nil {
						return nil, err
					}
					break
				}
				f := flags[name]
				if f == nil {
					return nil, fmt.Errorf("option -%s: is unknown", name)
				}
				*f = true
			}
		}
	}
	if len(o.urls) == 0 {
		return nil, errors.New("no URL specified")
	}
	if o.head && o.hasData {
		return nil, errors.New("you can only select one HTTP request method")
	}
	return o, nil
}

func curl(ctx context.Context, hc interp.HandlerContext, args []string, _ interp.ExecHandlerFunc) error {
	o, err := parseCurl(args, func(name string) ([]byte, error) {
		if name == "-" {
			return io.ReadAll(hc.Stdin)
		}
		return os.ReadFile(abs(hc, name))
	})
	if err != nil {
		return fail(hc, 2, "curl: %v", err)
	}
	code := 0
	for _, u := range o.urls {
		c, err := o.do(ctx, hc, u)
		if err != nil && (!o.silent || o.showError) {
			fmt.Fprintf(hc.Stderr, "curl: (%d) %v\n", c, err)
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
		code = c
	}
	if code != 0 {
		return interp.ExitStatus(uint8(code))
	}
	return nil
}

// do makes one request. It returns the exit code of curl.
func (o *curlOptions) do(ctx context.Context, hc interp.HandlerContext, raw string) (int, error) {
	u, err := wgetURL(raw)
	if errors.Is(err, errNoHost) {
		return 3, errors.New("URL rejected: No host part in the URL")
	}
	if err != nil {
		return 3, errors.New("URL rejected: Malformed input to a URL function")
	}
	method := o.method
	if method == "" {
		switch {
		case o.head:
			method = http.MethodHead
		case o.hasData:
			method = http.MethodPost
		default:
			method = http.MethodGet
		}
	}
	if o.maxTime > 0 {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, o.maxTime)
		defer cancel()
	}
	var body io.Reader
	if o.hasData {
		body = bytes.NewReader(o.data)
	}
	req, err := http.NewRequestWithContext(ctx, method, u.String(), body)
	if err != nil {
		return 3, err
	}
	if err := o.setHeaders(req); err != nil {
		return 2, err
	}
	client, err := o.client(hc, u)
	if err != nil {
		return 77, err
	}
	redirects := 0
	client.CheckRedirect = func(r *http.Request, via []*http.Request) error {
		if !o.location {
			return http.ErrUseLastResponse
		}
		if redirects = len(via); redirects > 50 {
			return errors.New("Maximum (50) redirects followed")
		}
		return nil
	}
	start := time.Now()
	if o.verbose {
		o.trace(hc.Stderr, req)
	}
	resp, err := client.Do(req)
	if err != nil {
		var wrapped *url.Error
		if errors.As(err, &wrapped) {
			err = wrapped.Err
		}
		o.report(hc.Stdout, nil, 0, 0, time.Since(start))
		return curlError(ctx, u, err, time.Since(start))
	}
	defer resp.Body.Close()
	status := "HTTP/1.1 " + resp.Status // fetch() does not tell the version
	if resp.ProtoMajor > 1 {
		status = fmt.Sprintf("HTTP/%d %s", resp.ProtoMajor, resp.Status)
	}
	if o.verbose {
		writeHeaders(hc.Stderr, "< ", status, resp.Header)
	}
	if o.fail && resp.StatusCode >= 400 {
		o.report(hc.Stdout, resp, 0, redirects, time.Since(start))
		return 22, fmt.Errorf("The requested URL returned error: %d", resp.StatusCode)
	}
	w := hc.Stdout
	name := o.output
	if o.remoteName {
		if name = path.Base(u.Path); name == "/" || name == "." {
			return 23, errors.New("Remote file name has no length")
		}
	}
	if name == os.DevNull {
		w = io.Discard // the file system of the page has no devices
	} else if name != "" && name != "-" {
		f, err := os.Create(abs(hc, name))
		if err != nil {
			return 23, fmt.Errorf("Failed to open the file %s: %v", name, unwrap(err))
		}
		defer f.Close()
		w = f
	}
	if o.include || o.head {
		writeHeaders(w, "", status, resp.Header)
	}
	n, err := io.Copy(w, resp.Body)
	o.report(hc.Stdout, resp, n, redirects, time.Since(start))
	if err != nil {
		return curlError(ctx, u, err, time.Since(start))
	}
	return 0, nil
}

func (o *curlOptions) setHeaders(req *http.Request) error {
	req.Header.Set("User-Agent", "curl/8 (tabernetes)")
	req.Header.Set("Accept", "*/*")
	if o.hasData {
		req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	}
	if o.agent != "" {
		req.Header.Set("User-Agent", o.agent)
	}
	if name, password, ok := strings.Cut(o.user, ":"); ok || o.user != "" {
		req.SetBasicAuth(name, password)
	}
	given := map[string]bool{}
	for _, h := range o.headers {
		k, v, ok := strings.Cut(h, ":")
		k, v = http.CanonicalHeaderKey(strings.TrimSpace(k)), strings.TrimSpace(v)
		switch {
		case !ok || k == "":
			return fmt.Errorf("option -H: expected <name>: <value>, got %q", h)
		case k == "Host":
			req.Host = v
		case v == "": // "Accept:" takes the header away
			req.Header.Del(k)
		case given[k]:
			req.Header.Add(k, v)
		default: // the first one replaces the one from above
			req.Header.Set(k, v)
			given[k] = true
		}
	}
	return nil
}

// client returns the way to u.
func (o *curlOptions) client(hc interp.HandlerContext, u *url.URL) (*http.Client, error) {
	port := u.Port()
	if port == "" {
		port = map[string]string{"http": "80", "https": "443"}[u.Scheme]
	}
	if o.resolve[u.Hostname()+":"+port] == "" && !inWasm(u.Hostname()) {
		return &http.Client{Transport: viaFetch{}}, nil
	}
	conf := &tls.Config{InsecureSkipVerify: o.insecure} // #nosec G402
	if o.cacert != "" {
		b, err := os.ReadFile(abs(hc, o.cacert))
		conf.RootCAs = x509.NewCertPool()
		if err != nil || !conf.RootCAs.AppendCertsFromPEM(b) {
			return nil, fmt.Errorf("error setting certificate file: %s", o.cacert)
		}
	}
	dial := func(ctx context.Context, network, addr string) (net.Conn, error) {
		// a redirect may lead to another host
		if to, ok := o.resolve[addr]; ok {
			addr = to
		}
		return dialWasm(ctx, network, addr)
	}
	return &http.Client{Transport: &http.Transport{DialContext: dial, TLSClientConfig: conf, DisableKeepAlives: true}}, nil
}

// trace prints the request like curl -v.
func (o *curlOptions) trace(w io.Writer, req *http.Request) {
	h := req.Header.Clone()
	host := req.Host
	if host == "" {
		host = req.URL.Host
	}
	h.Set("Host", host)
	writeHeaders(w, "> ", req.Method+" "+req.URL.RequestURI()+" HTTP/1.1", h)
}

func writeHeaders(w io.Writer, prefix, first string, h http.Header) {
	fmt.Fprintf(w, "%s%s\r\n", prefix, first)
	keys := make([]string, 0, len(h))
	for k := range h {
		keys = append(keys, k)
	}
	sort.Slice(keys, func(i, j int) bool { // Host first, as curl sends it
		if (keys[i] == "Host") != (keys[j] == "Host") {
			return keys[i] == "Host"
		}
		return keys[i] < keys[j]
	})
	for _, k := range keys {
		for _, v := range h[k] {
			fmt.Fprintf(w, "%s%s: %s\r\n", prefix, k, v)
		}
	}
	fmt.Fprintf(w, "%s\r\n", prefix)
}

// report writes what -w asks for. Without an answer the code is 000.
func (o *curlOptions) report(w io.Writer, resp *http.Response, size int64, redirects int, d time.Duration) {
	if o.writeOut == "" {
		return
	}
	if resp == nil {
		resp = &http.Response{Request: &http.Request{URL: &url.URL{}}}
	}
	code := fmt.Sprintf("%03d", resp.StatusCode)
	s := o.writeOut
	for k, v := range map[string]string{
		"http_code": code, "response_code": code, "content_type": resp.Header.Get("Content-Type"),
		"size_download": strconv.FormatInt(size, 10), "time_total": fmt.Sprintf("%.6f", d.Seconds()),
		"num_redirects": strconv.Itoa(redirects), "url_effective": resp.Request.URL.String(), "redirect_url": resp.Header.Get("Location"),
	} {
		s = strings.ReplaceAll(s, "%{"+k+"}", v)
	}
	io.WriteString(w, strings.NewReplacer(`\n`, "\n", `\t`, "\t", `\r`, "\r", "%%", "%").Replace(s))
}

// refused says if nobody listens on a port of the page. The network of Go in
// Wasm has only the text of the errno.
func refused(err error) bool {
	return err != nil && strings.Contains(err.Error(), syscall.ECONNREFUSED.Error())
}

// curlError returns the exit code and the message of curl for err.
func curlError(ctx context.Context, u *url.URL, err error, d time.Duration) (int, error) {
	var (
		unknown x509.UnknownAuthorityError
		name    x509.HostnameError
		cert    *tls.CertificateVerificationError
		record  tls.RecordHeaderError
		service serviceNameError
	)
	switch {
	case errors.Is(ctx.Err(), context.DeadlineExceeded):
		return 28, fmt.Errorf("Operation timed out after %d milliseconds", d.Milliseconds())
	case errors.As(err, &unknown), errors.As(err, &name), errors.As(err, &cert):
		return 60, fmt.Errorf("SSL certificate problem: %v (-k takes it anyway)", err)
	case errors.As(err, &record):
		return 35, errors.New("TLS connect error: wrong version number")
	case errors.As(err, &service):
		return 6, service
	case errors.Is(err, io.EOF), errors.Is(err, io.ErrUnexpectedEOF):
		return 52, errors.New("Empty reply from server")
	case !inWasm(u.Hostname()):
		return 7, fmt.Errorf("Failed to connect to %s: %v", u.Hostname(), err)
	}
	port := u.Port()
	if port == "" {
		port = map[string]string{"http": "80", "https": "443"}[u.Scheme]
	}
	if refused(err) {
		err = errors.New("Could not connect to server")
	}
	return 7, fmt.Errorf("Failed to connect to %s port %s after %d ms: %v", u.Hostname(), port, d.Milliseconds(), err)
}
