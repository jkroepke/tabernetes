// The backend of a page with Tabernetes. All of it is optional: a page without it runs the cluster, and
// lacks what a browser cannot do itself.
//
//	/mirror/<registry>/   the images of a registry, with the CORS headers that it does not send (mirror/)
//	/index/<registry>/    where the files are in the layers of these images, so that a pod starts before
//	                      its whole image is there (index/)
//	/github/              the files of releases on GitHub, which have no CORS headers either (github/)
//	/relay/               how a page and a node find each other, instead of https://ntfy.sh (relay/)
//	/gateway              TCP, UDP, ping and DNS for the pods, over a WebSocket (gateway/)
//	/turn                 logins for the TURN server, which has ports of its own: it carries the connections
//	                      between browsers that find no direct way (turn/)
//
// -features says which of them run.
// Every flag can be a variable of the environment too: -registry-mirror is REGISTRY_MIRROR.
package main

import (
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"net/http"
	"net/netip"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/jkroepke/tabernetes/backend/gateway"
	"github.com/jkroepke/tabernetes/backend/github"
	"github.com/jkroepke/tabernetes/backend/index"
	"github.com/jkroepke/tabernetes/backend/mirror"
	"github.com/jkroepke/tabernetes/backend/relay"
	"github.com/jkroepke/tabernetes/backend/turn"
)

// The parts of the backend. TURN is not in the default: it carries all the traffic of a connection.
var (
	allFeatures     = []string{"mirror", "index", "github", "relay", "gateway", "turn"}
	defaultFeatures = "mirror,index,github,relay,gateway"
)

// The secrets are no flags, because everybody on a computer sees those of a program.
const (
	dockerConfigEnv = "DOCKER_AUTH_CONFIG" // as GitLab CI calls it
	tokenEnv        = "GATEWAY_TOKEN"
	githubTokenEnv  = "GITHUB_API_TOKEN" // not GITHUB_TOKEN, which many computers have for gh, with private repositories
)

func main() {
	if err := run(os.Args[1:]); err != nil {
		if !errors.Is(err, flag.ErrHelp) {
			slog.Error(err.Error())
		}
		os.Exit(1)
	}
}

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

func run(args []string) error {
	fs := flag.NewFlagSet("backend", flag.ContinueOnError)
	var allowed, allow, deny, turnAllow list
	features := fs.String("features", defaultFeatures, "the parts that run: "+strings.Join(allFeatures, ", "))
	listen := fs.String("listen", "127.0.0.1:8090", "the address of the server")
	fs.Var(&allowed, "origin", "origin of a page that may use the server, such as https://lab.example.com; * for every page (default: pages on localhost)")
	registries := fs.String("registry-mirror", "docker.io,ghcr.io,quay.io,registry.k8s.io", "the registries that pages may pull from; name=URL asks another server for one, such as a cache")
	indexDir := fs.String("index-dir", cacheDir(), "directory for the indexes of the layers; empty for none")
	indexKeep := fs.Duration("index-keep", 7*24*time.Hour, "delete an index that nobody asked for in this time, 0 keeps all")
	fs.Var(&allow, "gateway-allow", "CIDR[:port] that the pods reach although it is private, such as 192.168.1.0/24 or 192.168.1.5/32:5432")
	fs.Var(&deny, "gateway-deny", "CIDR[:port] that the pods do not reach, stronger than -gateway-allow")
	dns := fs.String("gateway-dns", "", "name server for the pods, IP[:port] (default: the first one of /etc/resolv.conf)")
	maxClients := fs.Int("gateway-max-clients", 100, "how many pods can be connected")
	maxStreams := fs.Int("gateway-max-streams", 256, "how many connections and flows a pod can have")
	tokenFile := fs.String("gateway-token-file", "", "file with the token of the gateway (default: the variable "+tokenEnv+"; without one there is no gateway)")
	turnListen := fs.String("turn-listen", ":3478", "the address of the TURN server, for UDP and TCP")
	turnIP := fs.String("turn-ip", "", "the public IPv4 address of this server, for the TURN server")
	turnHost := fs.String("turn-host", "", "the name of the TURN server for the pages (default: the one of the backend)")
	turnPorts := fs.String("turn-ports", "49160-49259", "the UDP ports of the TURN server for the connections, one or more for each")
	turnRate := fs.Int("turn-max-rate", 20, "Mbit/s that a connection through the TURN server can have")
	fs.Var(&turnAllow, "turn-allow", "CIDR[:port] that the TURN server reaches although it is private, such as 192.168.1.0/24")
	cert := fs.String("tls-cert", "", "certificate file, for https: without a reverse proxy")
	key := fs.String("tls-key", "", "key file of -tls-cert")
	verbose := fs.Bool("verbose", false, "log every connection of the pods, and the requests of other pages")
	if err := parse(fs, args); err != nil {
		return err
	}
	if (*cert == "") != (*key == "") {
		return errors.New("-tls-cert and -tls-key belong together")
	}
	if *verbose {
		slog.SetLogLoggerLevel(slog.LevelDebug)
	}
	pages, err := parseOrigins(allowed)
	if err != nil {
		return err
	}

	on, err := parseFeatures(*features)
	if err != nil {
		return err
	}

	mux := http.NewServeMux()
	images, err := mirror.New(*registries, os.Getenv(dockerConfigEnv))
	if err != nil {
		return err
	}
	if on["mirror"] && len(images.Names()) > 0 {
		mux.Handle("/mirror/", pages.cors(false, http.StripPrefix("/mirror", images)))
		slog.Info("mirror", "registries", images.Names())
	}
	if on["index"] && len(images.Names()) > 0 && *indexDir != "" {
		ix, err := index.New(index.Options{Dir: *indexDir, Keep: *indexKeep, Parallel: 2, Open: images.Blob})
		if err != nil {
			return err
		}
		mux.Handle("/index/{registry}/", pages.cors(false, only(images.Has, http.StripPrefix("/index", ix))))
		slog.Info("index", "directory", *indexDir, "keep", *indexKeep)
	}

	if on["github"] {
		token := os.Getenv(githubTokenEnv)
		mux.Handle("/github/", pages.cors(false, http.StripPrefix("/github", github.New(token))))
		slog.Info("github", "token", token != "")
	}

	if on["relay"] {
		// the nodes in Docker use it too, which have no origin
		mux.Handle("/relay/", pages.cors(true, http.StripPrefix("/relay", relay.New())))
		slog.Info("relay")
	}

	var ts *turn.Server // nil answers a page that there is none
	if on["turn"] {
		if ts, err = startTURN(turn.Config{Listen: *turnListen, Host: *turnHost, Rate: *turnRate * 1e6 / 8}, *turnIP, *turnPorts, turnAllow); err != nil {
			return err
		}
		defer ts.Close()
		slog.Info("turn", "address", *turnListen, "ip", *turnIP, "ports", *turnPorts)
	}
	mux.Handle("/turn", pages.cors(false, ts))

	token, err := readToken(*tokenFile)
	if err != nil {
		return err
	}
	switch {
	case !on["gateway"]:
	case token == "":
		slog.Info("no gateway: it needs a token (" + tokenEnv + ")")
	default:
		g := newGateway(token, pages, *maxClients)
		g.config.MaxStreams = *maxStreams
		if g.config.Rules, err = gateway.NewRules(allow, deny); err != nil {
			return err
		}
		if g.config.NameServer, err = gateway.NameServer(*dns); err != nil {
			return fmt.Errorf("-gateway-dns: %w", err)
		}
		mux.Handle("/gateway", g)
		slog.Info("gateway", "dns", g.config.NameServer)
		if err := gateway.CanPing(); err != nil {
			slog.Warn("the pods cannot ping", "error", err)
		}
	}

	slog.Info("the backend listens", "address", *listen, "origins", pages.String())
	srv := &http.Server{Addr: *listen, Handler: mux, ReadHeaderTimeout: 10 * time.Second, IdleTimeout: 2 * time.Minute}
	if *cert != "" {
		return srv.ListenAndServeTLS(*cert, *key)
	}
	return srv.ListenAndServe()
}

// parseFeatures returns the parts that run.
func parseFeatures(s string) (map[string]bool, error) {
	var l list
	_ = l.Set(s)
	on := map[string]bool{}
	for _, name := range l {
		if !slices.Contains(allFeatures, name) {
			return nil, fmt.Errorf("-features: there is no %q, only %s", name, strings.Join(allFeatures, ", "))
		}
		on[name] = true
	}
	return on, nil
}

func startTURN(cfg turn.Config, ip, ports string, allow []string) (*turn.Server, error) {
	var err error
	if cfg.IP, err = netip.ParseAddr(ip); err != nil {
		return nil, fmt.Errorf("-turn-ip %q: the TURN server needs the public IPv4 address of this server", ip)
	}
	if cfg.MinPort, cfg.MaxPort, err = turn.ParsePorts(ports); err != nil {
		return nil, fmt.Errorf("-turn-ports: %w", err)
	}
	if cfg.Rate <= 0 {
		return nil, errors.New("-turn-max-rate: want more than 0")
	}
	rules, err := gateway.NewRules(allow, nil)
	if err != nil {
		return nil, fmt.Errorf("-turn-allow: %w", err)
	}
	cfg.Allows = rules.Allows
	s, err := turn.Start(cfg)
	if err != nil {
		return nil, fmt.Errorf("the TURN server: %w", err)
	}
	return s, nil
}

// cacheDir is where the indexes are by default.
func cacheDir() string {
	dir, err := os.UserCacheDir()
	if err != nil {
		return "tabernetes-index"
	}
	return filepath.Join(dir, "tabernetes-index")
}

// parse takes the value of a flag from the environment, unless args has it. An empty variable is none: a
// Compose file sets those that .env does not have.
func parse(fs *flag.FlagSet, args []string) error {
	if err := fs.Parse(args); err != nil {
		return err
	}
	if fs.NArg() > 0 {
		return fmt.Errorf("unknown argument %q", fs.Arg(0))
	}
	given := map[string]bool{}
	fs.Visit(func(f *flag.Flag) { given[f.Name] = true })
	var err error
	fs.VisitAll(func(f *flag.Flag) {
		name := strings.ToUpper(strings.ReplaceAll(f.Name, "-", "_"))
		if value := os.Getenv(name); value != "" && !given[f.Name] {
			if e := f.Value.Set(value); e != nil {
				err = errors.Join(err, fmt.Errorf("%s=%q: %w", name, value, e))
			}
		}
	})
	return err
}

// only passes the requests for the registries of the mirror on.
func only(has func(string) bool, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !has(r.PathValue("registry")) {
			http.Error(w, "the registry is not in the list of the mirror (REGISTRY_MIRROR)", http.StatusForbidden)
			return
		}
		next.ServeHTTP(w, r)
	})
}
