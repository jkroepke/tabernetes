package main

import (
	"context"
	"errors"
	"log"
	"os"
	"os/exec"
	"os/signal"
	"sync"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/unix"
)

// PID 1 inherits the processes whose parent has ended, such as the shim of containerd of every pod. One that nobody
// waits for stays as a zombie for as long as the node runs.

// own has the processes that the agent waits for itself (exec.Cmd): the reaper must leave their exit codes.
var own struct {
	sync.Mutex
	pids map[int]bool
}

// startOwn starts a process that waitOwn waits for.
func startOwn(cmd *exec.Cmd) error {
	own.Lock() // it may end before we know its PID
	defer own.Unlock()
	if err := cmd.Start(); err != nil {
		return err
	}
	if own.pids == nil {
		own.pids = map[int]bool{}
	}
	own.pids[cmd.Process.Pid] = true
	return nil
}

func waitOwn(cmd *exec.Cmd) error {
	defer func() {
		own.Lock()
		delete(own.pids, cmd.Process.Pid)
		own.Unlock()
	}()
	return cmd.Wait()
}

// reapOrphans waits for the processes that the agent has inherited as PID 1. All that it starts itself after this call
// has to go through startOwn.
func reapOrphans(ctx context.Context) {
	if os.Getpid() != 1 {
		return
	}
	ended := make(chan os.Signal, 1)
	signal.Notify(ended, syscall.SIGCHLD)
	go func() {
		defer signal.Stop(ended)
		for {
			// one of our own that has ended hides the others until waitOwn has taken it
			var again <-chan time.Time
			if !reap() {
				again = time.After(time.Second)
			}
			select {
			case <-ctx.Done():
				return
			case <-ended:
			case <-again:
			}
		}
	}()
}

// reap takes the orphans that have ended. False: one of our own is in front of them.
func reap() bool {
	own.Lock()
	defer own.Unlock()
	for {
		var info unix.Siginfo
		err := unix.Waitid(unix.P_ALL, 0, &info, unix.WEXITED|unix.WNOHANG|unix.WNOWAIT, nil)
		if errors.Is(err, unix.EINTR) {
			continue
		}
		pid := int(*(*int32)(unsafe.Add(unsafe.Pointer(&info), 16))) // si_pid of a 64-bit Linux
		if err != nil || pid == 0 {                                  // ECHILD, or none has ended
			return true
		}
		if own.pids[pid] {
			return false
		}
		if _, err := unix.Wait4(pid, nil, unix.WNOHANG, nil); err != nil && !errors.Is(err, unix.EINTR) {
			log.Printf("process %d: %v", pid, err)
			return true
		}
	}
}
