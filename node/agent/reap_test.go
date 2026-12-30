package main

import (
	"errors"
	"os"
	"os/exec"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// The test runs itself as PID 1 of a PID namespace.
func TestReapOrphans(t *testing.T) {
	if os.Getenv("REAP_AS_PID_1") == "" {
		cmd := exec.Command("/proc/self/exe", "-test.run=^TestReapOrphans$", "-test.v")
		cmd.Env = append(os.Environ(), "REAP_AS_PID_1=1")
		cmd.SysProcAttr = &syscall.SysProcAttr{
			Cloneflags:  syscall.CLONE_NEWUSER | syscall.CLONE_NEWPID,
			UidMappings: []syscall.SysProcIDMap{{HostID: os.Getuid(), Size: 1}},
			GidMappings: []syscall.SysProcIDMap{{HostID: os.Getgid(), Size: 1}},
		}
		out, err := cmd.CombinedOutput()
		if errors.Is(err, syscall.EPERM) {
			t.Skip("no user namespaces here")
		}
		if err != nil {
			t.Fatalf("%v\n%s", err, out)
		}
		return
	}
	if os.Getpid() != 1 {
		t.Fatalf("PID %d", os.Getpid())
	}
	reapOrphans(t.Context())
	// each leaves an orphan that ends before it, one that ends with it and one that ends later
	for range 20 {
		cmd := exec.Command("sh", "-c", "(true &); (sleep 0.05 &); (sleep 0.2 &); sleep 0.05; exit 3")
		if err := startOwn(cmd); err != nil {
			t.Fatal(err)
		}
		var exit *exec.ExitError
		if err := waitOwn(cmd); !errors.As(err, &exit) || exit.ExitCode() != 3 {
			t.Fatalf("our own process: %v", err)
		}
	}
	for deadline := time.Now().Add(5 * time.Second); ; time.Sleep(20 * time.Millisecond) {
		// ECHILD: there is no child, also none that has ended
		err := unix.Waitid(unix.P_ALL, 0, nil, unix.WEXITED|unix.WNOHANG|unix.WNOWAIT, nil)
		if errors.Is(err, unix.ECHILD) {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("orphans are left: %v", err)
		}
	}
}
