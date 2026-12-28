// SPDX-License-Identifier: MIT
// One instruction with halves in a loop, for halves.test.mjs: `halves <instruction> <FPCR>` runs it for each
// 48 bytes of stdin, which are V0, V1 and V2, and writes V0 to stdout. The test has the names of them.
typedef unsigned long u64;
typedef unsigned char u8;
static long sys(long nr, long a, long b, long c)
{
    register long x8 asm("x8") = nr, x0 asm("x0") = a, x1 asm("x1") = b, x2 asm("x2") = c;
    asm volatile("svc 0" : "+r"(x0) : "r"(x8), "r"(x1), "r"(x2) : "memory");
    return x0;
}
#define MAX (48 << 17)
static u8 in[MAX] __attribute__((aligned(64))), out[MAX / 3] __attribute__((aligned(64)));
static u64 num(const char *s)
{
    u64 v = 0;
    while (*s) v = v * 10 + (*s++ - '0');
    return v;
}
#define OP(n, text)                                                                                       \
    case n:                                                                                               \
        asm volatile(".balign 64\n1: ldp q0, q1, [%0], #32\n ldr q2, [%0], #16\n " text                    \
                     "\n str q0, [%1], #16\n subs %2, %2, #1\n b.ne 1b\n"                                  \
                     : "+r"(p), "+r"(o), "+r"(left) : : "v0", "v1", "v2", "cc", "memory");                 \
        break;
void go(u64 *sp)
{
    u64 op = num((const char *)sp[2]), fpcr = num((const char *)sp[3]), len = 0;
    long k;
    while (len < MAX && (k = sys(63, 0, (long)in + len, MAX - len)) > 0) len += k;
    u8 *p = in, *o = out;
    u64 left = len / 48;
    asm volatile("msr fpcr, %0" : : "r"(fpcr));
    switch (op) {
        OP(0, "fmla v0.8h, v1.8h, v2.8h")
        OP(1, "fmls v0.8h, v1.8h, v2.8h")
        OP(2, "fmla v0.4h, v1.4h, v2.4h")
        OP(3, "fmls v0.4h, v1.4h, v2.4h")
        OP(4, "fmla v0.8h, v1.8h, v2.h[0]")
        OP(5, "fmls v0.8h, v1.8h, v2.h[3]")
        OP(6, "fmla v0.4h, v1.4h, v2.h[6]")
        OP(7, "fmul v0.8h, v1.8h, v2.h[5]")
        OP(8, "fmul v0.4h, v1.4h, v2.h[2]")
        OP(9, "fadd v0.8h, v1.8h, v2.8h")
        OP(10, "fsub v0.8h, v1.8h, v2.8h")
        OP(11, "fabd v0.8h, v1.8h, v2.8h")
        OP(12, "fmul v0.8h, v1.8h, v2.8h")
        OP(13, "fdiv v0.8h, v1.8h, v2.8h")
        OP(14, "fadd v0.4h, v1.4h, v0.4h")
        OP(15, "fdiv v0.4h, v1.4h, v2.4h")
        OP(16, "fcvtl v0.4s, v1.4h")
        OP(17, "fcvtl2 v0.4s, v1.8h")
        OP(18, "fcvt s0, h1")
        OP(19, "fcvtn v0.4h, v2.4s")
        OP(20, "fcvtn2 v0.8h, v2.4s")
        OP(21, "fcvt h0, s2")
    }
    for (u64 at = 0; at < len / 3; at += k) k = sys(64, 1, (long)out + at, len / 3 - at);
    sys(93, 0, 0, 0);
}
asm(".globl _start\n_start: mov x0, sp\n b go\n");
