#include "go_asm.h"
#include "textflag.h"

// coldcall is called in place of a function whose code is not loaded yet
// (cold_js.go). 0(SP) is the PC to go on at: the function, and where in it.
// Like morestack, it saves the goroutine and goes on on the stack of g0.
TEXT runtime·coldcall(SB), NOSPLIT, $0-0
	MOVD g_m(g), R1
	MOVD m_g0(R1), R2

	NOP	SP	// tell vet SP changed - stop checking offsets
	MOVD 0(SP), g_sched+gobuf_pc(g)
	MOVD $8(SP), g_sched+gobuf_sp(g)
	MOVD CTXT, g_sched+gobuf_ctxt(g)

	Get g
	Get R2
	I64Eq
	If
		CALLNORESUME runtime·badcold(SB)
		CALLNORESUME runtime·abort(SB)
	End

	MOVD R2, g
	MOVD g_sched+gobuf_sp(R2), SP
	CALL runtime·coldpark(SB)
	UNDEF // coldpark does not return
