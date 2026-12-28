// The gateway gives the pods of a browser tab the internet: TCP, UDP, ping and DNS. A page has
// no sockets, so the worker of a pod (web/src/gateway.js) sends what the pod opens over a
// WebSocket, and this server opens it for the pod. It is optional, and nobody runs one for you.
//
// Whoever may use it acts from the network of this server. So a client needs the token, the
// page must come from an allowed origin, and private addresses are out of reach unless a rule
// allows them (rules.go).
package main

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"slices"
	"strings"
	"time"

	"github.com/coder/websocket"
)

const (
	// The subprotocols that a page asks for. The second one carries the token (in base64url without
	// padding): a browser sets no headers for a WebSocket, and a URL ends up in logs.
	protocol    = "tabernetes-gateway.v1"
	tokenPrefix = "tabernetes-gateway.token."

	tokenEnv = "TABERNETES_GATEWAY_TOKEN"
	minToken = 16 // characters
)

// list is a flag that can be repeated, or have several values with commas in between.
type list []string

func (l *list) String() string { return strings.Join(*l, ",") }

func (l *list) Set(s string) error {
	for v := range strings.SplitSeq(s, ",") {
		if v = strings.TrimSpace(v); v != "" {
			*l = append(*l, v)
		}
	}
	return nil
}

type server struct {
	token      [sha256.Size]byte
	origins    []string // "scheme://host:port"; "*" for all
	rules      *rules
	dns        string // the address of the name server
	maxStreams int
	clients    chan struct{} // a place for each client
}

func main() {
	if err := run(os.Args[1:]); err != nil {
		if !errors.Is(err, flag.ErrHelp) {
			slog.Error(err.Error())
		}
		os.Exit(1)
	}
}

func run(args []string) error {
	fs := flag.NewFlagSet("gateway", flag.ContinueOnError)
	var origins, allow, deny list
	listen := fs.String("listen", "127.0.0.1:8090", "the address of the server")
	tokenFile := fs.String("token-file", "", "file with the token of the clients (default: the variable "+tokenEnv+", else a new one at each start)")
	fs.Var(&origins, "origin", "origin of a page that may connect, such as https://lab.example.com; * for every page (default: pages on localhost)")
	fs.Var(&allow, "allow", "CIDR[:port] that is allowed although it is private, such as 192.168.1.0/24 or 192.168.1.5/32:5432")
	fs.Var(&deny, "deny", "CIDR[:port] that is denied, stronger than -allow")
	dns := fs.String("dns", "", "name server for the pods, IP[:port] (default: the first one of /etc/resolv.conf)")
	maxClients := fs.Int("max-clients", 100, "how many pods can be connected")
	maxStreams := fs.Int("max-streams", 256, "how many connections and flows a pod can have")
	cert := fs.String("tls-cert", "", "certificate file, for wss:// without a reverse proxy")
	key := fs.String("tls-key", "", "key file of -tls-cert")
	verbose := fs.Bool("verbose", false, "log every connection of the pods")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if fs.NArg() > 0 {
		return fmt.Errorf("unknown argument %q", fs.Arg(0))
	}
	if (*cert == "") != (*key == "") {
		return errors.New("-tls-cert and -tls-key belong together")
	}
	if *verbose {
		slog.SetLogLoggerLevel(slog.LevelDebug)
	}
	token, isNew, err := readToken(*tokenFile)
	if err != nil {
		return err
	}
	s, err := newServer(token, origins, allow, deny)
	if err != nil {
		return err
	}
	if s.dns, err = nameServer(*dns); err != nil {
		return err
	}
	s.maxStreams, s.clients = *maxStreams, make(chan struct{}, *maxClients)
	if isNew {
		slog.Info("no token is set, so this one is valid until the next start", "token", token)
	}
	slog.Info("the gateway listens", "address", *listen, "origins", s.origins, "dns", s.dns)
	if err := canPing(); err != nil {
		slog.Warn("the pods cannot ping", "error", err)
	}
	srv := &http.Server{Addr: *listen, Handler: s, ReadHeaderTimeout: 10 * time.Second}
	if *cert != "" {
		return srv.ListenAndServeTLS(*cert, *key)
	}
	return srv.ListenAndServe()
}

func readToken(file string) (token string, isNew bool, err error) {
	token = os.Getenv(tokenEnv)
	if file != "" {
		b, err := os.ReadFile(file)
		if err != nil {
			return "", false, err
		}
		if token = strings.TrimSpace(string(b)); token == "" {
			return "", false, fmt.Errorf("%s is empty", file)
		}
	}
	if token == "" {
		return rand.Text(), true, nil
	}
	if len(token) < minToken {
		return "", false, fmt.Errorf("the token is too short: it needs %d characters", minToken)
	}
	return token, false, nil
}

func newServer(token string, origins, allow, deny []string) (*server, error) {
	r, err := newRules(allow, deny)
	if err != nil {
		return nil, err
	}
	s := &server{token: sha256.Sum256([]byte(token)), rules: r}
	for _, o := range origins {
		if o != "*" {
			u, err := url.Parse(o)
			if err != nil || u.Scheme == "" || u.Host == "" || strings.Trim(u.Path, "/") != "" {
				return nil, fmt.Errorf("-origin %q: want scheme://host[:port]", o)
			}
			o = strings.ToLower(u.Scheme + "://" + u.Host)
		}
		s.origins = append(s.origins, o)
	}
	return s, nil
}

// allowsOrigin tells whether a page may connect. A client that is no browser sends no origin; the
// token is what keeps it out.
func (s *server) allowsOrigin(origin string) bool {
	if origin == "" || slices.Contains(s.origins, "*") {
		return true
	}
	if len(s.origins) > 0 {
		return slices.Contains(s.origins, strings.ToLower(origin))
	}
	u, err := url.Parse(origin)
	if err != nil {
		return false
	}
	ip, err := netip.ParseAddr(u.Hostname())
	return u.Hostname() == "localhost" || strings.HasSuffix(u.Hostname(), ".localhost") || err == nil && ip.IsLoopback()
}

func (s *server) allowsToken(r *http.Request) bool {
	for _, h := range r.Header.Values("Sec-WebSocket-Protocol") {
		for p := range strings.SplitSeq(h, ",") {
			enc, ok := strings.CutPrefix(strings.TrimSpace(p), tokenPrefix)
			if !ok {
				continue
			}
			token, err := base64.RawURLEncoding.DecodeString(enc)
			sum := sha256.Sum256(token)
			return err == nil && subtle.ConstantTimeCompare(sum[:], s.token[:]) == 1
		}
	}
	return false
}

func (s *server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	log := slog.With("client", r.RemoteAddr, "origin", r.Header.Get("Origin"))
	if f := r.Header.Get("X-Forwarded-For"); f != "" {
		log = log.With("forwardedFor", f)
	}
	switch {
	case !s.allowsOrigin(r.Header.Get("Origin")):
		log.Warn("refused: the origin is not allowed (-origin)")
		http.Error(w, "the origin of the page is not allowed", http.StatusForbidden)
		return
	case !s.allowsToken(r):
		log.Warn("refused: wrong token")
		http.Error(w, "wrong token", http.StatusUnauthorized)
		return
	}
	select {
	case s.clients <- struct{}{}:
		defer func() { <-s.clients }()
	default:
		log.Warn("refused: too many clients (-max-clients)")
		http.Error(w, "too many clients", http.StatusServiceUnavailable)
		return
	}
	ws, err := websocket.Accept(w, r, &websocket.AcceptOptions{
		Subprotocols:       []string{protocol},
		InsecureSkipVerify: true, // allowsOrigin has checked it
	})
	if err != nil {
		log.Warn("no WebSocket", "error", err)
		return
	}
	defer ws.CloseNow()
	if ws.Subprotocol() != protocol {
		ws.Close(websocket.StatusProtocolError, "this gateway speaks "+protocol)
		return
	}
	log.Info("connected")
	err = newSession(r.Context(), s, ws, log).run()
	log.Info("disconnected", "reason", err)
}
