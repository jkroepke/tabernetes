package cmd

import (
	"context"
	"errors"
	"log"
	"log/slog"

	"github.com/fatih/color"

	"helm.sh/helm/v4/internal/stdio"
	"helm.sh/helm/v4/pkg/cli"
	"helm.sh/helm/v4/pkg/kube"
)

// Process is what a run of helm gets: streams, environment and network.
type Process = stdio.Process

// Interrupt is Ctrl-C for the helm that runs. It is false when helm would just
// end: then the caller goes on without it.
func Interrupt() bool { return stdio.Interrupt() }

// Run is the main function of helm (cmd/helm) for a process that goes on after
// it: it returns the exit code, and puts back what helm changes for the whole
// process. Only one may run at a time.
func Run(ctx context.Context, args []string, p Process, colors bool) (code int) {
	defer stdio.Start(p)()
	defer func(l *slog.Logger) { slog.SetDefault(l) }(slog.Default())
	defer func() {
		if r := recover(); r != nil {
			exit, ok := r.(stdio.Exit)
			if !ok {
				panic(r)
			}
			code = int(exit)
		}
	}()
	kube.ManagedFieldsManager = "helm"
	color.NoColor = !colors
	settings = cli.New()

	cmd, err := NewRootCmd(stdio.Stdout, args, setupLogging)
	if err != nil {
		slog.Warn("command failed", slog.Any("error", err))
		return 1
	}
	defer cmd.ForgetCompletions()
	cmd.SetArgs(args)
	cmd.SetIn(stdio.Stdin)
	cmd.SetOut(stdio.Stdout)
	cmd.SetErr(stdio.Stderr)
	if err := cmd.ExecuteContext(ctx); err != nil {
		if cerr, ok := errors.AsType[CommandError](err); ok {
			return cerr.ExitCode
		}
		return 1
	}
	return 0
}

// setupLogging is SetupLogging, but the log package of the process stays what it
// is: slog.SetDefault sends it to the logger of helm.
func setupLogging(debug bool) {
	w, flags := log.Writer(), log.Flags()
	SetupLogging(debug)
	log.SetOutput(w)
	log.SetFlags(flags)
}
