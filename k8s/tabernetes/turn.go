package main

import (
	"sync/atomic"
	"syscall/js"
	"time"

	"mvdan.cc/sh/v3/interp"
)

// Go in Wasm interrupts no goroutine, and the event loop of JavaScript gets a
// turn only when none can run. A loop of the shell that never waits, such as
// "while :; do :; done" or "until kubectl get pod web; do :; done", kept
// everything else away: Ctrl-C did nothing, and no container started. So the
// shell gives JavaScript a turn before a statement, at most every turnEvery.
const turnEvery = 10 * time.Millisecond

var (
	turnZero = time.Now()
	turnLast atomic.Int64 // of the last turn, or of the start of a command line
)

func init() {
	interp.TabernetesTurn = func() {
		if int64(time.Since(turnZero))-turnLast.Load() >= int64(turnEvery) {
			turn()
			countTurn()
		}
	}
}

func countTurn() { turnLast.Store(int64(time.Since(turnZero))) }

// turn waits until the event loop of JavaScript had a turn.
func turn() {
	done := make(chan struct{})
	ch := js.Global().Get("MessageChannel").New() // setTimeout waits 4 ms when it is called again and again
	port := ch.Get("port1")
	f := js.FuncOf(func(js.Value, []js.Value) any {
		port.Call("close")
		close(done)
		return nil
	})
	defer f.Release()
	port.Set("onmessage", f)
	ch.Get("port2").Call("postMessage", js.Null())
	<-done
}
