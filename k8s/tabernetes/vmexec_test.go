package main

import (
	"bytes"
	"io"
	"testing"
	"testing/iotest"
)

func TestStdinPipe(t *testing.T) {
	want := bytes.Repeat([]byte("0123456789abcdef"), 100_000)
	for name, in := range map[string]io.Reader{
		"whole":    bytes.NewReader(want),
		"pieces":   iotest.HalfReader(bytes.NewReader(want)),
		"data+EOF": iotest.DataErrReader(bytes.NewReader(want)),
	} {
		p := newStdinPipe()
		go p.fill(in)
		var got, buf []byte
		for {
			b, ok := p.take(buf)
			if !ok {
				break
			}
			if len(b) == 0 || len(b) > stdinFrame {
				t.Fatalf("%s: a frame of %d bytes", name, len(b))
			}
			got = append(got, b...)
			buf = b
		}
		if !bytes.Equal(got, want) {
			t.Errorf("%s: %d bytes, want %d", name, len(got), len(want))
		}
	}
	// the session ends while the VM does not take anything
	p := newStdinPipe()
	done := make(chan struct{})
	go func() { p.fill(bytes.NewReader(want)); close(done) }()
	p.close()
	<-done
}
