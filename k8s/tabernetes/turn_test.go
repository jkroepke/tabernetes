package main

import (
	"context"
	"errors"
	"strings"
	"syscall/js"
	"testing"

	"mvdan.cc/sh/v3/interp"
	"mvdan.cc/sh/v3/syntax"
)

// Ctrl-C comes from JavaScript: it has to end a loop that never waits.
func TestTurn(t *testing.T) {
	for _, src := range []string{
		"while ((i++ < most)); do :; done",
		"for ((i = 0; i < most; i++)); do x=$i; done",
		"until [[ $((i++)) = $most ]]; do x=1; done",
		"(while ((i++ < most)); do :; done) | cat",
		"x=$(while ((i++ < most)); do :; done)",
	} {
		f, err := syntax.NewParser().Parse(strings.NewReader("i=0 most=2000000; "+src), "")
		if err != nil {
			t.Fatal(err)
		}
		r, err := interp.New(interp.ExecHandlers(func(interp.ExecHandlerFunc) interp.ExecHandlerFunc {
			return func(context.Context, []string) error { return nil }
		}))
		if err != nil {
			t.Fatal(err)
		}
		ctx, cancel := context.WithCancel(context.Background())
		stop := js.FuncOf(func(js.Value, []js.Value) any { cancel(); return nil })
		js.Global().Call("setTimeout", stop, 30)
		if err := r.Run(ctx, f); !errors.Is(err, context.Canceled) {
			t.Errorf("%s: %v", src, err)
		}
		<-ctx.Done()
		stop.Release()
	}
}
