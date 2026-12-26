package runtime

import "internal/abi"

// Cold code: k8s/split.mjs takes the functions that no first visit runs out of
// the binary. The page loads them later, and until then a short function
// stands in for each of them. It calls coldcall (cold_js_wasm.s), and the
// goroutine waits here until the code is there. Then it goes on at the same PC.
// To the rest of the program that is like a preemption in the prologue.

// coldWaiting are the goroutines that wait for cold code, linked by schedlink.
var coldWaiting guintptr

// coldcall is what a cold function calls until it is there (cold_js_wasm.s).
func coldcall()

// coldcallPC keeps coldcall in the binary: only split.mjs adds calls of it.
var coldcallPC uintptr

// coldpark parks the goroutine that called a cold function. It runs on the
// stack of the scheduler, and never returns.
func coldpark() {
	mp := getg().m
	gp := mp.curg
	if !canPreemptM(mp) {
		print("runtime: cold function ", funcname(findfunc(gp.sched.pc)), "\n")
		throw("cold function called while the goroutine cannot wait")
	}
	if gp.sched.pc&0xffff != 0 {
		// Not a call: a function that was called by the cold one returned to
		// it. That happens after a hibernation, when the code was there
		// before. The results are on the stack, where only the cold function
		// knows them: the garbage collector must not move the stack, and takes
		// everything there for a pointer (coldCode in patch.go).
		gp.sched.ctxt = nil
		gp.asyncSafePoint = true
	}
	gp.waitreason = waitReasonZero
	casgstatus(gp, _Grunning, _Gwaiting)
	dropg()
	gp.schedlink = coldWaiting
	coldWaiting.set(gp)
	schedule()
}

// badcold ends the program: the scheduler itself called a cold function.
func badcold() {
	print("runtime: cold function on g0\n")
	throw("cold function called by the scheduler")
}

// coldwake lets every goroutine try again. While the code is still not
// there, they come back to coldpark.
func coldwake() {
	coldcallPC = abi.FuncPCABI0(coldcall)
	gp := coldWaiting.ptr()
	coldWaiting = 0
	for gp != nil {
		next := gp.schedlink.ptr()
		gp.schedlink = 0
		gp.asyncSafePoint = false
		goready(gp, 1)
		gp = next
	}
}
