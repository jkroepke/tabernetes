// SPDX-License-Identifier: MIT
// Loops that show what a jump costs in JIT code: MODE 0 a loop in one page, 1 a direct jump
// to another page and back, 2 an indirect one, 3 an indirect jump in the page, 4 a call
// and a return across pages, 5 a dispatch through a table to 8 pages (6: in one page), 7 a
// loop of 50 instructions without a jump, 8 loads and stores in such a loop.
//   for m in 0 1 2 3 4 5 6 7 8; do aarch64-linux-gnu-gcc -DMODE=$m -static -nostdlib -Wl,--build-id=none -Wl,-z,max-page-size=4096 -o bin/m$m micro.S; done
//   node micro.mjs bin/m1        (CPU=file.wasm, JIT=0, NOCHAIN=1)
.text
.globl _start
_start:
    mov x0, #0x2000000   // 33.5M iterations
    lsl x0, x0, #1
    mov x1, #0
#if MODE==0
1:  add x1, x1, #1
    add x2, x1, x0
    eor x3, x2, x1
    subs x0, x0, #1
    b.ne 1b
    b done
#elif MODE==1
    b A
.balign 4096
A:  add x1, x1, #1
    add x2, x1, x0
    b B
.balign 4096
B:  eor x3, x2, x1
    subs x0, x0, #1
    b.ne A
    b done
#elif MODE==2
    adr x9, B
    b A
.balign 4096
A:  add x1, x1, #1
    add x2, x1, x0
    br x9
.balign 4096
B:  eor x3, x2, x1
    subs x0, x0, #1
    b.ne A
    b done
#elif MODE==3
    adr x9, B
A:  add x1, x1, #1
    add x2, x1, x0
    br x9
    nop
B:  eor x3, x2, x1
    subs x0, x0, #1
    b.ne A
    b done
#elif MODE==4
    b A
.balign 4096
A:  bl F
    eor x3, x2, x1
    subs x0, x0, #1
    b.ne A
    b done
.balign 4096
F:  add x1, x1, #1
    add x2, x1, x0
    ret
#elif MODE==5
    adr x5, tab
    b H0
.macro H n
.balign 4096
H\n: add x1, x1, #1
    subs x0, x0, #1
    b.eq done
    eor x2, x0, x0, lsr #3
    and x2, x2, #7
    ldr x4, [x5, x2, lsl #3]
    br x4
.endm
    H 0
    H 1
    H 2
    H 3
    H 4
    H 5
    H 6
    H 7
.balign 8
tab: .quad H0, H1, H2, H3, H4, H5, H6, H7
#elif MODE==7
    lsr x0, x0, #3
1:
.rept 16
    add x1, x1, #1
    add x2, x1, x0
    eor x3, x2, x1
.endr
    subs x0, x0, #1
    b.ne 1b
    b done
#elif MODE==8
    lsr x0, x0, #3
    sub sp, sp, #64
1:
.rept 12
    str x1, [sp, #8]
    ldr x2, [sp, #16]
    add x1, x1, #1
    ldrb w3, [sp, #24]
.endr
    subs x0, x0, #1
    b.ne 1b
    b done
#elif MODE==6
    adr x5, tab
    b H0
.macro H n
H\n: add x1, x1, #1
    subs x0, x0, #1
    b.eq done
    eor x2, x0, x0, lsr #3
    and x2, x2, #7
    ldr x4, [x5, x2, lsl #3]
    br x4
.endm
    H 0
    H 1
    H 2
    H 3
    H 4
    H 5
    H 6
    H 7
.balign 8
tab: .quad H0, H1, H2, H3, H4, H5, H6, H7
#endif
done:
    mov x0, #0
    mov x8, #93
    svc #0
