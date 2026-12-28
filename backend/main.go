// The backend of a page with Tabernetes. All of it is optional: a page without it runs the cluster, and
// lacks what a browser cannot do itself.
//
//	/mirror/<registry>/   the images of a registry, with the CORS headers that it does not send (mirror/)
//	/index/<registry>/    where the files are in the layers of these images, so that a pod starts before
//	                      its whole image is there (index/)
//	/relay/               how a page and a node find each other, instead of https://ntfy.sh (relay/)
//	/gateway              TCP, UDP, ping and DNS for the pods, over a WebSocket (gateway/)
//
// Every flag can be a variable of the environment too: -registry-mirror is REGISTRY_MIRROR.
package main

import (
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/jkroepke/tabernetes/backend/gateway"
	"github.com/jkroepke/tabernetes/backend/index"
	"github.com/jkroepke/tabernetes/backend/mirror"
	"github.com/jkroepke/tabernetes/backend/relay"
)

// The secrets are no flags, because everybody on a computer sees those of a program.
const (
	dockerConfigEnv = "DOCKER_AUTH_CONFIG" // as GitLab CI calls it
	tokenEnv        = "GATEWAY_TOKEN"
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
	var allowed, allow, deny list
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

	mux := http.NewServeMux()
	images, err := mirror.New(*registries, os.Getenv(dockerConfigEnv))
	if err != nil {
		return err
	}
	if len(images.Names()) > 0 {
		mux.Handle("/mirror/", pages.cors(false, http.StripPrefix("/mirror", images)))
		slog.Info("mirror", "registries", images.Names())
		if *indexDir != "" {
			ix, err := index.New(index.Options{Dir: *indexDir, Keep: *indexKeep, Parallel: 2, Open: images.Blob})
			if err != nil {
				return err
			}
			mux.Handle("/index/{registry}/", pages.cors(false, only(images.Has, http.StripPrefix("/index", ix))))
			slog.Info("index", "directory", *indexDir, "keep", *indexKeep)
		}
	}

	// the nodes in Docker use it too, which have no origin
	mux.Handle("/relay/", pages.cors(true, http.StripPrefix("/relay", relay.New())))

	token, err := readToken(*tokenFile)
	if err != nil {
		return err
	}
	if token == "" {
		slog.Info("no gateway: it needs a token (" + tokenEnv + ")")
	} else {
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
