package main

import (
	"bufio"
	"context"
	"crypto/rand"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"sync"
	"time"

	"k8s.io/cri-streaming/pkg/streaming/remotecommand"
	utilexec "k8s.io/utils/exec"
)

// kubectl exec and attach for a pod in a VM. Its init listens on
// vmExecPort (wasmkernel/init/init.c), and the kubelet connects to it through the
// network card of the VM, as port-forward does. The kubelet sends one line of
// JSON, then both sides send frames: one byte type, four bytes big-endian
// length, the payload.

const vmExecPort = 60250

// frames to the VM
const (
	vmStdin  = 0
	vmClose  = 1 // stdin ended
	vmResize = 2 // rows, cols: uint16 each
)

// frames from the VM
const (
	vmStdout   = 1
	vmStderr   = 2
	vmExit     = 3 // exit code: int32
	vmError    = 4 // the command did not start
	vmStdinAck = 5 // the previous stdin frame was consumed
	vmOffset   = 7 // attach: how many bytes the container wrote before: uint64
)

// exec runs cmd in the container c (probes).
func (v *vmPod) exec(ctx context.Context, c *tabCtr, cmd []string, in io.Reader, out, errOut io.Writer) error {
	return v.stream(ctx, c, nil, cmd, in, out, errOut, false, nil)
}

// errAttachClosed is the end of an attach without the exit code of the
// container: its last output may be missing.
var errAttachClosed = errors.New("the connection to the container ended")

// stream runs cmd in the container c. With attach, it attaches to its main
// process instead, and attach gets the bytes that the process wrote before.
func (v *vmPod) stream(ctx context.Context, c *tabCtr, attach func(before int), cmd []string, in io.Reader, out, errOut io.Writer, tty bool, resize <-chan remotecommand.TerminalSize) error {
	conn, err := v.dial(vmExecPort)
	if err != nil {
		return fmt.Errorf("failed to connect to the container: %w", err)
	}
	defer conn.Close()
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	go func() {
		<-ctx.Done()
		conn.Close()
	}()

	// stdin is read from now on: the size of the terminal comes behind the keys
	// that were typed before kubectl was connected
	p := newStdinPipe()
	if in != nil {
		go p.fill(in)
		go func() {
			<-ctx.Done()
			p.close()
		}()
	}
	req := map[string]any{"cmd": cmd, "tty": tty, "stdin": in != nil, "attach": attach != nil, "offset": attach != nil, "container": c.index}
	if tty && resize != nil {
		// kubectl sends the size of its terminal right away, if its output is one
		select {
		case s, ok := <-resize:
			if ok {
				req["rows"], req["cols"] = s.Height, s.Width
			}
		case <-time.After(time.Second):
		}
	}
	line, _ := json.Marshal(req)
	if _, err := conn.Write(append(line, '\n')); err != nil {
		return err
	}
	var mu sync.Mutex
	send := func(t byte, b []byte) error {
		mu.Lock()
		defer mu.Unlock()
		buf := make([]byte, 5+len(b))
		buf[0] = t
		binary.BigEndian.PutUint32(buf[1:], uint32(len(b)))
		copy(buf[5:], b)
		_, err := conn.Write(buf)
		return err
	}
	stdinAck := make(chan struct{}, 1)
	if in != nil {
		go func() {
			var buf []byte
			for {
				b, ok := p.take(buf)
				if !ok {
					send(vmClose, nil)
					// as containerd: without stdinOnce, the container goes on and the client is done
					if attach != nil && !c.spec.StdinOnce {
						cancel()
					}
					return
				}
				if send(vmStdin, b) != nil {
					return
				}
				buf = b
				select {
				case <-stdinAck:
				case <-ctx.Done():
					return
				}
			}
		}()
	}
	if resize != nil {
		go func() {
			for {
				select {
				case s, ok := <-resize:
					if !ok {
						return
					}
					b := make([]byte, 4)
					binary.BigEndian.PutUint16(b, s.Height)
					binary.BigEndian.PutUint16(b[2:], s.Width)
					if send(vmResize, b) != nil {
						return
					}
				case <-ctx.Done():
					return
				}
			}
		}()
	}

	r := bufio.NewReader(conn)
	var h [5]byte
	for {
		if _, err := io.ReadFull(r, h[:]); err != nil {
			if attach != nil { // kubectl went away, or the container ended
				return errAttachClosed
			}
			if ctx.Err() != nil {
				return nil
			}
			return fmt.Errorf("the connection to the container broke: %w", err)
		}
		b := make([]byte, binary.BigEndian.Uint32(h[1:]))
		if _, err := io.ReadFull(r, b); err != nil {
			return err
		}
		switch h[0] {
		case vmStdinAck:
			select {
			case stdinAck <- struct{}{}:
			default:
			}
		case vmOffset:
			if attach != nil && len(b) == 8 {
				attach(int(binary.BigEndian.Uint64(b)))
			}
		case vmStdout:
			out.Write(b)
		case vmStderr:
			errOut.Write(b)
		case vmExit:
			if len(b) != 4 {
				return errors.New("bad exit frame")
			}
			if code := int(int32(binary.BigEndian.Uint32(b))); code != 0 && attach == nil {
				return utilexec.CodeExitError{Err: fmt.Errorf("command terminated with exit code %d", code), Code: code}
			}
			return nil
		case vmError:
			if attach != nil {
				return errors.New(string(b))
			}
			// what containerd and runc say
			return fmt.Errorf("failed to exec in container: failed to start exec %q: OCI runtime exec failed: exec failed: unable to start container process: %s: unknown", execID(), b)
		}
	}
}

// stdinPipe collects stdin while the VM works on the frame before: kubectl
// sends pieces of at most 32 KiB, and the way to the VM and back takes ~2 ms.
type stdinPipe struct {
	mu   sync.Mutex
	cond *sync.Cond
	b    []byte
	done bool
}

// stdinFrame is the size of a frame at most (MAX_FRAME of init is 1 MiB).
const stdinFrame = 256 << 10

func newStdinPipe() *stdinPipe {
	p := &stdinPipe{}
	p.cond = sync.NewCond(&p.mu)
	return p
}

// fill reads in until it ends.
func (p *stdinPipe) fill(in io.Reader) {
	defer p.close()
	buf := make([]byte, 32<<10)
	for {
		n, err := in.Read(buf)
		p.mu.Lock()
		for len(p.b)+n > stdinFrame && !p.done {
			p.cond.Wait()
		}
		p.b = append(p.b, buf[:n]...)
		done := p.done
		p.cond.Broadcast()
		p.mu.Unlock()
		if err != nil || done {
			return
		}
	}
}

func (p *stdinPipe) close() {
	p.mu.Lock()
	p.done = true
	p.cond.Broadcast()
	p.mu.Unlock()
}

// take returns what is there, at least one byte, or false at the end. It
// takes the buffer of the call before for what comes next.
func (p *stdinPipe) take(buf []byte) ([]byte, bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	for len(p.b) == 0 {
		if p.done {
			return nil, false
		}
		p.cond.Wait()
	}
	b := p.b
	p.b = buf[:0]
	p.cond.Broadcast()
	return b, true
}

func execID() string {
	b := make([]byte, 32)
	rand.Read(b)
	return hex.EncodeToString(b)
}

// ask sends init a request that it answers itself, without a process; add gets
// each part of the answer.
func (v *vmPod) ask(ctx context.Context, req map[string]any, add func([]byte) error) error {
	conn, err := v.dial(vmExecPort)
	if err != nil {
		return err
	}
	defer conn.Close()
	defer context.AfterFunc(ctx, func() { conn.Close() })()
	line, _ := json.Marshal(req)
	if _, err := conn.Write(append(line, '\n')); err != nil {
		return err
	}
	r := bufio.NewReader(conn)
	for {
		var h [5]byte
		if _, err := io.ReadFull(r, h[:]); err != nil {
			return err
		}
		b := make([]byte, binary.BigEndian.Uint32(h[1:]))
		if _, err := io.ReadFull(r, b); err != nil {
			return err
		}
		switch h[0] {
		case vmStdout:
			if err := add(b); err != nil {
				return err
			}
		case vmExit:
			return nil
		default:
			return errors.New(string(b))
		}
	}
}

// readVolume reads a file of a volume of the pod.
func (v *vmPod) readVolume(ctx context.Context, volume, name string) ([]byte, error) {
	var data []byte
	err := v.ask(ctx, map[string]any{"volume": volume, "file": name}, func(b []byte) error {
		data = append(data, b...)
		return nil
	})
	if err != nil && err.Error() == "no such file or directory" {
		err = os.ErrNotExist
	}
	return data, err
}
