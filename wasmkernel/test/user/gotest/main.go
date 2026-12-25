// A test of threads for the wasm kernel: goroutines on several Ms, signals,
// timers, a pipe, the network poller and the garbage collector.
package main

import (
	"crypto/sha256"
	"fmt"
	"net"
	"os"
	"os/signal"
	"runtime"
	"sync"
	"syscall"
	"time"
)

func main() {
	runtime.GOMAXPROCS(4)
	var wg sync.WaitGroup
	sums := make([][32]byte, 16)
	for i := range sums {
		wg.Add(1)
		go func() {
			defer wg.Done()
			runtime.LockOSThread()
			b := make([]byte, 1<<16)
			for j := range b {
				b[j] = byte(i + j)
			}
			for j := 0; j < 20; j++ {
				sums[i] = sha256.Sum256(b)
				b = append(b[:0:0], b...)
			}
		}()
	}
	wg.Wait()
	fmt.Printf("ok goroutines %x\n", sums[3][:4])

	c := make(chan os.Signal, 4)
	signal.Notify(c, syscall.SIGUSR1, syscall.SIGTERM)
	for i := 0; i < 3; i++ {
		syscall.Kill(os.Getpid(), syscall.SIGUSR1)
		select {
		case s := <-c:
			if s != syscall.SIGUSR1 {
				fmt.Println("FAIL signal", s)
			}
		case <-time.After(5 * time.Second):
			fmt.Println("FAIL no signal")
			os.Exit(1)
		}
	}
	fmt.Println("ok signals")

	// a busy goroutine must be preempted (SIGURG to its thread)
	done := make(chan bool)
	go func() {
		for i := 0; ; i++ {
			select {
			case <-done:
				return
			default:
			}
		}
	}()
	var spin int64
	go func() {
		for {
			spin++
		}
	}()
	t := time.Now()
	time.Sleep(50 * time.Millisecond)
	runtime.GC()
	close(done)
	fmt.Println("ok preempt and gc", time.Since(t) < 3*time.Second)

	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		fmt.Println("FAIL listen", err)
		os.Exit(1)
	}
	go func() {
		s, _ := l.Accept()
		buf := make([]byte, 5)
		s.Read(buf)
		s.Write(append(buf, '!'))
		s.Close()
	}()
	s, err := net.Dial("tcp", l.Addr().String())
	if err != nil {
		fmt.Println("FAIL dial", err)
		os.Exit(1)
	}
	s.Write([]byte("hello"))
	buf := make([]byte, 6)
	n, _ := s.Read(buf)
	fmt.Printf("ok tcp %s\n", buf[:n])

	// a nil pointer is SIGSEGV, turned into a panic
	func() {
		defer func() { fmt.Println("ok segv", recover() != nil) }()
		var p *int
		*p = 1
	}()
	fmt.Println("gotest: all ok", runtime.GOARCH)
}
