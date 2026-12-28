// SPDX-License-Identifier: MIT
// Loops of one kind of instruction each, for ops.mjs: `ops <number> <rounds>` runs 16 of them
// per round. The numbers count the lines with OP from 0, ops.mjs reads the names here.
.macro OP name, a, b, c, d
    .section .rodata
    .word 8f - table
    .text
    .balign 4096
8:  \a
    \b
    \c
    \d
    \a
    \b
    \c
    \d
    \a
    \b
    \c
    \d
    \a
    \b
    \c
    \d
    subs x19, x19, #1
    b.ne 8b
    b done
.endm

    .section .rodata
    .balign 4
table:
    .text
.globl _start
_start:
    ldr x0, [sp, #16]
    bl number
    mov x20, x1
    ldr x0, [sp, #24]
    bl number
    mov x19, x1
    // floats from 1 on in v16 to v23, bytes in v24 to v27, small shifts in v28, halves in v30
    // and v31, memory at x21
    adrp x21, data
    add x21, x21, :lo12:data
    ld1 {v16.16b-v19.16b}, [x21], #64
    ld1 {v20.16b-v23.16b}, [x21], #64
    ld1 {v24.16b-v27.16b}, [x21], #64
    ld1 {v30.16b, v31.16b}, [x21], #32
    mov v8.16b, v25.16b
    movi v28.8h, #2
    movi v29.16b, #0
    adrp x22, table
    add x22, x22, :lo12:table
    ldrsw x9, [x22, x20, lsl #2]
    add x9, x9, x22
    br x9
number:
    mov x1, #0
1:  ldrb w2, [x0], #1
    cbz w2, 2f
    sub w2, w2, #48
    add x1, x1, x1, lsl #2
    add x1, x2, x1, lsl #1
    b 1b
2:  ret
done:
    mov x0, #0
    mov x8, #93
    svc #0

OP "FMLA by element", "fmla v0.2d, v16.2d, v18.d[0]", "fmla v1.2d, v16.2d, v18.d[1]", "fmla v2.4s, v20.4s, v22.s[0]", "fmla v3.4s, v20.4s, v22.s[3]"
OP "FMUL by element", "fmul v0.2d, v16.2d, v18.d[0]", "fmul v1.2d, v16.2d, v18.d[1]", "fmul v2.4s, v20.4s, v22.s[0]", "fmul v3.4s, v20.4s, v22.s[3]"
OP "FMLA (had code before)", "fmla v0.2d, v16.2d, v18.2d", "fmla v1.2d, v17.2d, v18.2d", "fmla v2.4s, v20.4s, v22.4s", "fmla v3.4s, v21.4s, v22.4s"
OP "FCMGT, FCMGE, FCMEQ", "fcmgt v0.2d, v16.2d, v18.2d", "fcmge v1.4s, v20.4s, v22.4s", "fcmeq v2.2d, v16.2d, v18.2d", "fcmgt v3.4s, v20.4s, #0.0"
OP "FMAXNM, FMINNM", "fmaxnm v0.2d, v16.2d, v18.2d", "fminnm v1.4s, v20.4s, v22.4s", "fmaxnm d2, d16, d18", "fminnm d3, d16, d18"
OP "FABS, FNEG, FABD", "fabs v0.2d, v16.2d", "fneg v1.4s, v20.4s", "fabd v2.2d, v16.2d, v18.2d", "fabs v3.4s, v20.4s"
OP "FSQRT", "fsqrt v0.2d, v16.2d", "fsqrt v1.4s, v20.4s", "fsqrt v2.2d, v17.2d", "fsqrt v3.4s, v21.4s"
OP "FADDP, FMAXV", "faddp v0.2d, v16.2d, v18.2d", "faddp d1, v16.2d", "faddp v2.4s, v20.4s, v22.4s", "fmaxv s3, v20.4s"
OP "FRINTM, FRINTP of a scalar", "frintm d0, d16", "frintp d1, d16", "frintm d2, d17", "frintz d3, d17"
OP "FRINTA of a scalar", "frinta d0, d16", "frinta d1, d17", "frinta s2, s20", "frinta s3, s21"
OP "FRINTM, FRINTN", "frintm v0.2d, v16.2d", "frintn v1.4s, v20.4s", "frintz v2.2d, v16.2d", "frintp v3.4s, v20.4s"
OP "FCVTMS, FCVTAS to X", "fcvtms x0, d16", "fcvtas x1, d17", "fcvtps w2, d16", "fcvtns x3, s20"
OP "FCVTZS, FCVTNS", "fcvtzs v0.4s, v20.4s", "fcvtzs v1.2d, v16.2d", "fcvtns v2.4s, v20.4s", "fcvtzu v3.4s, v21.4s"
OP "SCVTF of 64 bits", "scvtf v0.2d, v24.2d", "scvtf v1.2d, v25.2d", "ucvtf v2.2d, v24.2d", "scvtf v3.2d, v26.2d"
OP "FCVTL, FCVTN", "fcvtl v0.2d, v20.2s", "fcvtl2 v1.2d, v20.4s", "fcvtn v2.2s, v16.2d", "fcvtn2 v3.4s, v17.2d"
OP "FCCMP", "fcmp d16, d17", "fccmp d17, d18, #0, mi", "fcmp d18, d17", "fccmp d17, d16, #4, mi"
OP "XTN", "xtn v0.2s, v24.2d", "xtn2 v0.4s, v25.2d", "xtn v1.8b, v24.8h", "xtn v2.4h, v24.4s"
OP "SQXTN, SQXTUN, UQXTN", "sqxtn v0.8b, v24.8h", "sqxtun v1.8b, v24.8h", "uqxtn2 v2.16b, v25.8h", "sqxtn v3.4h, v25.4s"
OP "SQRSHRN, UQSHRN", "sqrshrn v0.4h, v24.4s, #7", "sqrshrn2 v0.8h, v25.4s, #7", "uqshrn v1.8b, v24.8h, #4", "sqrshrun v2.8b, v25.8h, #3"
OP "ADDHN2, RADDHN", "raddhn v0.8b, v24.8h, v25.8h", "addhn2 v0.16b, v24.8h, v26.8h", "raddhn v1.4h, v24.4s, v25.4s", "subhn2 v1.8h, v24.4s, v25.4s"
OP "SQDMULH, SQRDMULH", "sqdmulh v0.8h, v24.8h, v25.8h", "sqdmulh v1.8h, v24.8h, v8.h[1]", "sqrdmulh v2.8h, v24.8h, v8.h[2]", "sqrdmulh v3.8h, v24.8h, v26.8h"
OP "UHADD, URHADD, SHSUB", "uhadd v0.16b, v24.16b, v25.16b", "urhadd v1.16b, v24.16b, v25.16b", "shadd v2.4s, v24.4s, v25.4s", "shsub v3.4s, v24.4s, v25.4s"
OP "SSHL, USHL, SRSHL", "sshl v0.8h, v24.8h, v28.8h", "ushl v1.8h, v24.8h, v28.8h", "srshl v2.8h, v24.8h, v28.8h", "sshl v3.16b, v24.16b, v29.16b"
OP "SABA, SQABS, MUL of bytes", "uaba v0.16b, v24.16b, v25.16b", "sqabs v1.8h, v24.8h", "mul v2.16b, v24.16b, v25.16b", "saba v3.4s, v24.4s, v25.4s"
OP "SDOT, UDOT", "sdot v0.4s, v24.16b, v25.16b", "udot v1.4s, v24.16b, v25.16b", "sdot v2.4s, v24.16b, v26.4b[1]", "udot v3.4s, v25.16b, v26.16b"
OP "ADDV, UMAXV, SADDLV", "addv s0, v24.4s", "umaxv b1, v24.16b", "saddlv s2, v24.8h", "sminv b3, v24.16b"
OP "ADD, CMGT, ADDP of a D", "add d0, d24, d25", "cmgt d1, d24, d25", "addp d2, v24.2d", "sub d3, d24, d25"
OP "SMOV", "smov x0, v24.h[1]", "smov w1, v24.b[3]", "smov x2, v24.s[1]", "smov w3, v25.h[2]"
OP "LD1 and ST1 of a lane", "ld1 {v0.s}[1], [x21]", "ld1 {v1.d}[1], [x21]", "st1 {v2.s}[2], [x21]", "ld1 {v3.b}[5], [x21]"
OP "LD1R", "ld1r {v0.4s}, [x21]", "ld1r {v1.16b}, [x21]", "ld1r {v2.2d}, [x21]", "ld1r {v3.8h}, [x21]"
OP "LD2, ST2", "ld2 {v0.16b, v1.16b}, [x21]", "ld2 {v2.4s, v3.4s}, [x21]", "st2 {v0.16b, v1.16b}, [x21]", "st2 {v2.2d, v3.2d}, [x21]"
OP "LD3, ST3", "ld3 {v0.16b-v2.16b}, [x21]", "ld3 {v3.8b-v5.8b}, [x21]", "st3 {v0.16b-v2.16b}, [x21]", "st3 {v3.4s-v5.4s}, [x21]"
OP "LD4, ST4", "ld4 {v0.16b-v3.16b}, [x21]", "ld4 {v4.8b-v7.8b}, [x21]", "st4 {v0.16b-v3.16b}, [x21]", "st4 {v4.8h-v7.8h}, [x21]"
OP "MRS of FPCR", "mrs x0, fpcr", "mrs x1, fpsr", "mrs x2, fpcr", "mrs x3, fpcr"
OP "FMLA, FADD of halves", "fmla v0.8h, v30.8h, v31.8h", "fmla v1.8h, v31.8h, v8.h[1]", "fadd v2.8h, v30.8h, v31.8h", "fmul v3.4h, v30.4h, v31.4h"
OP "FCVTL, FCVTN of halves", "fcvtl v0.4s, v30.4h", "fcvtl2 v1.4s, v31.8h", "fcvtn v2.4h, v20.4s", "fcvtn2 v3.8h, v21.4s"

    .data
    .balign 64
data:
    .double 1.5, 2.25, 3.75, 4.5, 5.125, 6.5, 7.75, 8.25
    .float 1.5, 2.25, 3.75, 4.5, 5.125, 6.5, 7.75, 8.25, 1.25, 2.5, 3.5, 4.75, 5.5, 6.25, 7.5, 8.75
    .hword 1, 200, 3000, 40, 5, 600, 70, 8, 11, 21, 310, 41, 51, 6100, 71, 81
    .hword 12, 22, 320, 42, 52, 620, 72, 82, 13, 23, 330, 43, 53, 630, 73, 83
    .hword 0x3c00, 0x3e00, 0x4100, 0x2e66, 0xbc00, 0x3555, 0xb800, 0x3a00, 0x3800, 0xbe00, 0x3d00, 0x3111, 0x3c00, 0xb555, 0x2c00, 0x3b00
    .space 128
