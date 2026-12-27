package main

import (
	"bytes"
	"context"
	"fmt"
	"testing"
	"time"

	corev1 "k8s.io/api/core/v1"
)

func TestLogBufferBytes(t *testing.T) {
	b := newLogBuffer()
	for i := range 6000 { // the first lines are dropped
		fmt.Fprintf(b, "line %d\n", i)
	}
	b.Write([]byte("no end"))
	_, next, _ := b.since(0)
	end := b.start(next)
	if want := 10*7 + 90*8 + 900*9 + 5000*10; end != want {
		t.Fatalf("%d bytes before the line %d, want %d", end, next, want)
	}
	for _, c := range []struct {
		i, j int
		want string
	}{
		{end, end + 100, "no end"},
		{end - 10, end + 2, "line 5999\nno"},
		{end - 3, end - 1, "99"},
		{end, end, ""},
		{0, 100, ""}, // dropped
	} {
		if got := string(b.between(c.i, c.j)); got != c.want {
			t.Errorf("bytes %d to %d: %q, want %q", c.i, c.j, got, c.want)
		}
	}
	ctx := context.Background()
	if !b.wait(ctx, end+6, time.Second) {
		t.Error("the bytes are there")
	}
	if b.wait(ctx, end+7, 20*time.Millisecond) {
		t.Error("there are no more bytes")
	}
	time.AfterFunc(20*time.Millisecond, b.finish)
	if !b.wait(ctx, end+7, time.Second) {
		t.Error("the end of the container ends the wait")
	}
	if got := string(b.between(end, end+100)); got != "no end" {
		t.Errorf("the last line without its end: %q", got)
	}
}

// What a client that read the log and attaches then gets.
func TestUnseen(t *testing.T) {
	c := &tabCtr{spec: corev1.Container{Name: "a"}, logs: newLogBuffer()}
	tp := &tabPod{ctrs: []*tabCtr{c}}
	c.tp = tp
	e := executor{tp}
	ctx := context.Background()
	tp.newRun(c)
	c.logs.Write([]byte("one\ntwo\n$ "))

	var out bytes.Buffer
	e.unseen("a", false).until(ctx, 10, &out)
	if out.String() != "one\ntwo\n$ " {
		t.Errorf("before the first read: %q", out.String())
	}
	_, next, _ := c.logs.since(0)
	c.seen, c.seenAt = c.logs.start(next), time.Now()
	u := e.unseen("a", true)
	out.Reset()
	u.until(ctx, 10, &out)
	if out.String() != "$ " {
		t.Errorf("after a read: %q", out.String())
	}
	if e.unseen("a", true).logs != nil {
		t.Error("a second attach gets the output again")
	}
	go func() {
		time.Sleep(20 * time.Millisecond)
		c.logs.Write([]byte("exit"))
		c.logs.finish()
	}()
	out.Reset()
	if !u.rest(ctx, 0, &out) || out.String() != "$ exit" {
		t.Errorf("after the end: %q", out.String())
	}
	out.Reset()
	if !u.rest(ctx, 12, &out) || out.String() != "it" {
		t.Errorf("after an attach that broke off: %q", out.String())
	}
	if (unseen{}).rest(ctx, 0, &out) {
		t.Error("nothing to tell")
	}
	c.seenAt = time.Now().Add(-time.Minute)
	if e.unseen("a", false).logs != nil {
		t.Error("an old read counts")
	}
}

func TestOnLocalhost(t *testing.T) {
	for server, want := range map[string]bool{
		"localhost:8080": true, "http://localhost:8001": true, "http://127.0.0.1:8001/": true, "http://[::1]:80": true,
		"https://127.0.0.1:6443": false, "https://example.com": false, "http://100.80.0.1": false, "": false,
	} {
		if got := onLocalhost(server); got != want {
			t.Errorf("%q: %v", server, got)
		}
	}
}
