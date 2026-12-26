// Package stdio is what helm has of a process of its own: standard streams,
// environment, signals, exit and the network. In the page every program shares
// one process, so vendorHelm (patch.go) makes helm use this package instead of
// os, log and signal. One helm runs at a time (pkg/cmd/run.go).
package stdio

import (
	"context"
	"io"
	"log"
	"log/slog"
	"net/http"
	"os"
	"strings"
	"sync"
)

// Process is one run of helm.
type Process struct {
	Stdin          io.Reader
	Stdout, Stderr io.Writer
	Env            func(name string) (string, bool)
	// HTTP sends the requests to chart repositories, Registry the ones to OCI
	// registries.
	HTTP, Registry http.RoundTripper
}

var (
	mu       sync.Mutex
	process  Process
	ctx      = context.Background()
	end      = func() {}
	notified []chan<- os.Signal
)

// Start makes p the process. The returned func ends it: the requests that still
// run are canceled, and what is written goes to nowhere.
func Start(p Process) func() {
	mu.Lock()
	defer mu.Unlock()
	process, notified = p, nil
	ctx, end = context.WithCancel(context.Background())
	return func() {
		mu.Lock()
		defer mu.Unlock()
		end()
		process, notified = Process{}, nil
	}
}

// Context is context.Background: it ends with the process.
func Context() context.Context {
	mu.Lock()
	defer mu.Unlock()
	return ctx
}

func current() Process {
	mu.Lock()
	defer mu.Unlock()
	return process
}

type stdin struct{}

func (stdin) Read(b []byte) (int, error) {
	if r := current().Stdin; r != nil {
		return r.Read(b)
	}
	return 0, io.EOF
}

// Fd is no terminal.
func (stdin) Fd() uintptr { return ^uintptr(0) }

type stream func(Process) io.Writer

func (s stream) Write(b []byte) (int, error) {
	if w := s(current()); w != nil {
		return w.Write(b)
	}
	return len(b), nil
}

// The standard streams. They can be kept: each use goes to the process of now.
var (
	Stdin  stdin
	Stdout = stream(func(p Process) io.Writer { return p.Stdout })
	Stderr = stream(func(p Process) io.Writer { return p.Stderr })
)

// LookupEnv is os.LookupEnv.
func LookupEnv(name string) (string, bool) {
	if env := current().Env; env != nil {
		return env(name)
	}
	return "", false
}

// Getenv is os.Getenv.
func Getenv(name string) string {
	v, _ := LookupEnv(name)
	return v
}

// Log is the log package once helm has set its slog.Logger as the default. (That
// would send the log of the whole process to the terminal, see SetupLogging.)
var Log = log.New(toSlog{}, "", 0)

type toSlog struct{}

func (toSlog) Write(b []byte) (int, error) {
	slog.Info(strings.TrimSuffix(string(b), "\n"))
	return len(b), nil
}

// Exit is what Fatal panics with: the exit code.
type Exit int

// Fatal is log.Fatal.
func Fatal(v ...any) {
	Log.Print(v...)
	panic(Exit(1))
}

// Notify is signal.Notify.
func Notify(c chan<- os.Signal, _ ...os.Signal) {
	mu.Lock()
	defer mu.Unlock()
	notified = append(notified, c)
}

// Interrupt sends the signal of Ctrl-C to who asked for it. Without anybody
// (false) it ends the process.
func Interrupt() bool {
	mu.Lock()
	defer mu.Unlock()
	if len(notified) == 0 {
		end()
		return false
	}
	for _, c := range notified {
		select {
		case c <- os.Interrupt:
		default:
		}
	}
	return true
}

type transport func(Process) http.RoundTripper

func (t transport) RoundTrip(r *http.Request) (*http.Response, error) {
	if rt := t(current()); rt != nil {
		return rt.RoundTrip(r)
	}
	return http.DefaultTransport.RoundTrip(r)
}

// The transports of the clients of helm.
var (
	HTTP     http.RoundTripper = transport(func(p Process) http.RoundTripper { return p.HTTP })
	Registry http.RoundTripper = transport(func(p Process) http.RoundTripper { return p.Registry })
)
