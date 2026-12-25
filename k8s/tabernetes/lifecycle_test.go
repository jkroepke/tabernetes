package main

import (
	"testing"
	"time"
)

func TestParseSignal(t *testing.T) {
	for s, want := range map[string]int{
		"SIGQUIT": 3, "QUIT": 3, "quit": 3, "3": 3, "SIGWINCH": 28, "SIGRTMIN": 34, "SIGRTMIN+3": 37, "RTMAX-1": 63, "64": 64,
		"": 0, "0": 0, "65": 0, "-1": 0, "SIGNO": 0, "SIGTERM+1": 0, "SIGRTMAX+1": 0, "SIGRTMIN-1": 0, "SIGRTMIN+x": 0, "<undefined>": 0,
	} {
		if got := parseSignal(s); got != want {
			t.Errorf("%q: %d, want %d", s, got, want)
		}
	}
}

// A second delete makes the grace period shorter, never longer.
func TestGraceShorten(t *testing.T) {
	g := newGrace(time.Hour)
	defer g.end()
	g.shorten(2 * time.Hour)
	if d := time.Until(g.until); d > time.Hour {
		t.Errorf("%v left", d)
	}
	if g.Err() != nil {
		t.Error("over")
	}
	g.shorten(time.Millisecond)
	select {
	case <-g.Done():
	case <-time.After(5 * time.Second):
		t.Error("not over")
	}
	g.shorten(time.Hour) // no effect
	if g.Err() == nil {
		t.Error("goes on")
	}
}
