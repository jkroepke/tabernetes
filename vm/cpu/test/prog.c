// SPDX-License-Identifier: MIT
// Test program for the AArch64 CPU, without a libc:
//   aarch64-linux-gnu-gcc -O2 -static -nostdlib -ffreestanding -o prog prog.c
// prog hello | fault | atomic | code | mix <n> [seed] | work <n> [seed] | getpid <n> | fp | mem <n> | fploop <n> | neon <n>
typedef unsigned long u64;
typedef unsigned int u32;
typedef unsigned char u8;

static long sys(long nr, long a, long b, long c, long d, long e, long f)
{
  register long x8 __asm__("x8") = nr;
  register long x0 __asm__("x0") = a;
  register long x1 __asm__("x1") = b;
  register long x2 __asm__("x2") = c;
  register long x3 __asm__("x3") = d;
  register long x4 __asm__("x4") = e;
  register long x5 __asm__("x5") = f;
  __asm__ volatile("svc #0" : "+r"(x0) : "r"(x8), "r"(x1), "r"(x2), "r"(x3), "r"(x4), "r"(x5) : "memory");
  return x0;
}
#define SYS_write 64
#define SYS_exit 93
#define SYS_getpid 172
#define SYS_brk 214
#define SYS_munmap 215
#define SYS_mmap 222
#define SYS_mprotect 226

static u64 slen(const char *s) { u64 n = 0; while (s[n]) n++; return n; }
static void puts_(const char *s) { sys(SYS_write, 1, (long)s, slen(s), 0, 0, 0); }
static void hex(const char *name, u64 v)
{
  char b[64]; int n = 0;
  while (*name) b[n++] = *name++;
  b[n++] = '=';
  for (int i = 60; i >= 0; i -= 4) b[n++] = "0123456789abcdef"[(v >> i) & 15];
  b[n++] = '\n';
  sys(SYS_write, 1, (long)b, n, 0, 0, 0);
}
static u64 num(const char *s) { u64 v = 0; while (*s) v = v * 10 + (*s++ - '0'); return v; }
static int eq(const char *a, const char *b) { while (*a && *a == *b) a++, b++; return *a == *b; }
static void *map(u64 len, int prot) { return (void *)sys(SYS_mmap, 0, len, prot, 0x22, -1, 0); }

static void hello(void)
{
  puts_("hello from user mode\n");
  hex("pid", sys(SYS_getpid, 0, 0, 0, 0, 0, 0));
  u64 brk = sys(SYS_brk, 0, 0, 0, 0, 0, 0);
  u8 *p = (u8 *)sys(SYS_brk, brk + (1 << 20), 0, 0, 0, 0, 0) - (1 << 20);
  hex("brk", (u64)p == brk);
  u64 sum = 0;
  for (u64 i = 0; i < (1 << 20); i += 4096) p[i] = i >> 12;
  for (u64 i = 0; i < (1 << 20); i += 4096) sum += p[i];
  hex("sum", sum);
}

// A loop with memory accesses, calls and conditions
static u64 __attribute__((noinline)) step(u64 *t, u64 i, u64 acc)
{
  t[i & 255] += acc ^ (i << 3);
  return acc * 6364136223846793005ul + t[(i * 7) & 255];
}
static u64 seed;
static u64 work(u64 n)
{
  static u64 t[256];
  u64 acc = seed;
  for (u64 i = 0; i < n; i++) {
    acc = step(t, i, acc);
    if (acc & 1) acc += 3; else acc ^= i;
  }
  return acc;
}

// Every fault is reported to the test, which looks at the registers and
// resumes at x19. x20 counts what ran after a fault that should not have.
#define FAULT(setup, insn) __asm__ volatile(setup "\n adr x19, 1f\n" insn "\n add x20, x20, #1\n 1:" \
  : : "r"(lo), "r"(hi), "r"(ro) : "x0", "x1", "x2", "x3", "x4", "x19", "x20", "x30", "memory")
static void fault(void)
{
  // three pages: none, read-write, none; and a read-only page
  u8 *m = map(3 * 4096, 3);
  sys(SYS_munmap, (long)m, 4096, 0, 0, 0, 0);
  sys(SYS_munmap, (long)m + 2 * 4096, 4096, 0, 0, 0, 0);
  register u8 *lo __asm__("x9") = m + 4096, *hi __asm__("x10") = m + 2 * 4096;
  register u8 *ro __asm__("x11") = map(4096, 1);
  __asm__ volatile("mov x20, #0" : : : "x20");
  lo[0] = 1;
  FAULT("mov x1, #0x10", "ldr x0, [x1]");                           // 0 read of an unmapped page
  FAULT("mov x0, #7", "str x0, [x11, #8]");                          // 1 write to a read-only page
  FAULT("sub x1, x10, #8\n mov x2, #2\n mov x3, #3", "ldp x2, x3, [x1], #16");  // 2 second half faults: nothing changes
  FAULT("mov x1, x9\n mov x2, #5", "str x2, [x1, #-8]!");            // 3 pre-index: no writeback
  FAULT("sub x1, x10, #4\n mov x2, #-1", "str x2, [x1]");            // 4 crosses into an unmapped page: nothing written
  FAULT("", ".inst 0x00000000");                                     // 5 udf
  FAULT("", "brk #5");                                               // 6
  FAULT("add x1, x9, #1", "ldxr x0, [x1]");                          // 7 exclusive, not aligned
  FAULT("mov x1, #0x4000", "blr x1");                                // 8 jump to an unmapped page
  FAULT("adr x1, 1f\n add x1, x1, #2", "br x1");                     // 9 pc not aligned
  FAULT("sub x1, x10, #16\n mov x2, #0\n mov x4, #64", "ld1 {v0.16b, v1.16b}, [x1], x4"); // 10 vector load over the end
  FAULT("mov x1, x11", "ldaddal x0, x2, [x1]");                      // 11 atomic on a read-only page
  FAULT("", "mrs x0, ttbr0_el1");                                    // 12 not for EL0
  FAULT("", "msr daifset, #2");                                      // 13
  FAULT("sub x1, x10, #8", "dc zva, x1\n ldr x0, [x1, #-8]\n dc zva, x10"); // 14 the second ZVA faults
  FAULT("", "ic ivau, x10");                                         // 15 the code of a page that is not there
  FAULT("add x1, x9, #1\n ldxrb w0, [x1]", "stxrh w2, w0, [x1]");    // 16 the mark is of a smaller access
  u64 ran;
  __asm__ volatile("mov %0, x20" : "=r"(ran));
  hex("ran", ran);
  hex("lo", *(u64 *)(hi - 8) | lo[0]);
  puts_("faults done\n");
}

static void atomic(void)
{
  static u64 cell[2] __attribute__((aligned(16)));
  u64 old, st, n = 0;
  cell[0] = 5;
  for (int i = 0; i < 1000; i++) {
    // the usual loop with exclusives
    do {
      __asm__ volatile("ldxr %0, [%2]\n add %0, %0, #3\n stxr %w1, %0, [%2]" : "=&r"(old), "=&r"(st) : "r"(cell) : "memory");
      n += st;
    } while (st);
  }
  hex("ldxr", cell[0]);
  hex("retries", n);
  // a store exclusive without a load fails, and after CLREX too
  __asm__ volatile("mov x1, #9\n stxr %w0, x1, [%1]" : "=&r"(st) : "r"(cell) : "x1", "memory");
  hex("stxr", st);
  __asm__ volatile("ldxr x1, [%1]\n clrex\n stxr %w0, x1, [%1]" : "=&r"(st) : "r"(cell) : "x1", "memory");
  hex("clrex", st);
  old = 1;
  __asm__ volatile("ldaddal %0, %0, [%1]" : "+r"(old) : "r"(cell) : "memory");
  hex("ldadd", old * 1000000 + cell[0]);
  u64 exp = cell[0];
  __asm__ volatile("mov x1, #77\n casal %0, x1, [%1]" : "+r"(exp) : "r"(cell) : "x1", "memory");
  hex("cas", exp * 1000 + cell[0]);
  exp = 1;
  __asm__ volatile("mov x1, #88\n casal %0, x1, [%1]" : "+r"(exp) : "r"(cell) : "x1", "memory");
  hex("casfail", exp * 1000 + cell[0]);
  old = 200;
  __asm__ volatile("ldsmaxal %0, %0, [%1]\n swpal %0, x1, [%1]" : "+r"(old) : "r"(cell) : "x1", "memory");
  hex("smax", old * 1000 + cell[0]);
  cell[0] = 1; cell[1] = 2;
  __asm__ volatile("mov x0, #1\n mov x1, #2\n mov x2, #10\n mov x3, #20\n caspal x0, x1, x2, x3, [%0]" : : "r"(cell) : "x0", "x1", "x2", "x3", "memory");
  hex("casp", cell[0] * 100 + cell[1]);
  // a store to another address between the two keeps the mark, also STLR, in the interpreter as in a
  // module (the architecture allows both, but the two must agree: the same loop runs in both)
  cell[0] = 0; n = 0;
  for (int i = 0; i < 3000; i++) {
    __asm__ volatile("ldxr x1, [%1]\n add x1, x1, #1\n stlr x1, [%2]\n stxr %w0, x1, [%1]" : "=&r"(st) : "r"(cell), "r"(cell + 1) : "x1", "memory");
    n += st;
  }
  hex("stlr", n * 1000000 + cell[0]);
}

// Code that changes: written by the program (IC IVAU) and remapped
static void code(void)
{
  u32 *m = map(4096, 7);
  u64 (*f)(u64) = (u64 (*)(u64))m;
  for (int round = 1; round <= 3; round++) {
    m[0] = 0x91000000 | (round << 10);  // add x0, x0, #round
    m[1] = 0xd65f03c0;                  // ret
    __asm__ volatile("ic ivau, %0\n dsb ish\n isb" : : "r"(m));
    u64 s = 0;
    for (int i = 0; i < 300000; i++) s = f(s);
    hex(round == 1 ? "a" : round == 2 ? "b" : "c", s);
  }
  // a new mapping at the same address with other code
  sys(SYS_munmap, (long)m, 4096, 0, 0, 0, 0);
  u32 *m2 = (u32 *)sys(SYS_mmap, (long)m, 4096, 7, 0x32, -1, 0);
  m2[0] = 0x91001000;  // add x0, x0, #4
  m2[1] = 0xd65f03c0;
  u64 s = 0;
  for (int i = 0; i < 300000; i++) s = f(s);
  hex("d", s);
}

// Uses every kind of state that a task switch must keep
static void mix(u64 n)
{
  double d = 1.0;
  u64 acc = seed;
  __asm__ volatile("msr tpidr_el0, %0" : : "r"(acc * 3));
  for (u64 i = 1; i <= n; i++) {
    d = d * 1.0000001 + (double)(i & 7) / 3.0;
    acc = work(3) ^ (acc << 1) ^ (u64)d;
    if ((acc & 0xff) == 0) {
      u64 t;
      __asm__ volatile("mrs %0, tpidr_el0" : "=r"(t));
      acc += t;
    }
  }
  hex("mix", acc ^ (u64)(d * 1000));
}

// A pointer with a tag in the top byte: BLR, BR and RET go to the function without the tag in the pc,
// and an exclusive store finds the mark of a load through the other pointer to the same memory.
u64 tag_seven(void);
__asm__(".text\n .balign 4\n tag_seven:\n mov x0, #7\n ret\n");
static void tag(void)
{
  static u64 cell;
  u64 t = 0x5a00000000000000ul, sum = 0, failed = 0;
  for (int i = 0; i < 3000; i++) {
    u64 f = (u64)tag_seven | t, p = (u64)&cell, q = p | t, a, b;
    __asm__ volatile("blr %2\n mov x9, x0\n adr x30, 1f\n br %2\n 1: add x9, x9, x0\n adr x30, 2f\n ret %2\n 2: add %0, x9, x0\n"
      " ldxr x9, [%4]\n add x9, x9, #1\n stxr w10, x9, [%3]\n mov %1, x10\n ldxr x9, [%3]\n add x9, x9, #1\n stxr w10, x9, [%4]\n add %1, %1, x10"
      : "=&r"(a), "=&r"(b) : "r"(f), "r"(p), "r"(q) : "x0", "x9", "x10", "x30", "memory");
    sum += a; failed += b;
  }
  hex("tag", sum);
  hex("failed", failed);
  hex("cell", cell);
}

// Words that are no instruction: each one is reported to the test as SIGILL, which resumes at x19.
static void undef(void)
{
  static const u32 words[] = {
    0x4900058e, 0xc9749867, 0x095685f4, 0xc9653a22, // the group of the exclusives with bit 24
    0x0f9e05b4, 0x2f950755, 0x4fca0662, 0x6fc40690, // AdvSIMD shifts by immediate with bit 23, vector
    0x5f947480, 0x7f8c6717, 0x5fdd0675, 0x7fda0740, // and scalar
    0x5e4b02b4, 0x5e8a003c, 0x5ed90334,             // SHA with three registers and a size
    0xd52b7435,                                     // SYSL (DC ZVA with L)
    0xd50330ff, 0xd50331ff, 0xd50334ff,             // SB, which ID_AA64ISAR1 does not have, also with a CRm
    0x1e622820,                                     // fadd d0, d1, d2: runs
  };
  u32 *m = map(4096, 7);
  u8 *buf = map(65536, 3);
  u64 ran = 0;
  for (u64 i = 0; i < sizeof words / sizeof words[0]; i++) {
    m[2 * i] = words[i];
    m[2 * i + 1] = 0xd65f03c0;
  }
  __asm__ volatile("ic ivau, %0\n dsb ish\n isb" : : "r"(m));
  for (u64 i = 0; i < sizeof words / sizeof words[0]; i++) {
    register u64 *at __asm__("x21") = (u64 *)(buf + 32768);
    register u32 *f __asm__("x22") = m + 2 * i;
    register u64 n __asm__("x20") = ran;
    __asm__ volatile("mov x12, x21\n mov x3, x21\n mov x15, x21\n mov x17, x21\n adr x19, 1f\n blr x22\n add x20, x20, #1\n 1:"
      : "+r"(n) : "r"(at), "r"(f) : "x0", "x1", "x2", "x3", "x4", "x5", "x6", "x7", "x12", "x14", "x15", "x17", "x19", "x30",
        "v0", "v1", "v2", "v3", "v20", "v21", "v22", "v23", "v28", "memory", "cc");
    ran = n;
  }
  hex("ran", ran);
}

static void fp(void)
{
  volatile double a = 1.5, b = 0.1, z = 0.0;
  volatile float f = 3.25f;
  hex("add", (u64)((a + b) * 1e15));
  hex("div", (u64)((a / b) * 1e15));
  hex("fma", (u64)(__builtin_fma(a, b, -0.15) * 1e30));
  { double s; __asm__("fsqrt %d0, %d1" : "=w"(s) : "w"(a)); hex("sqrt", (u64)(s * 1e15)); }
  hex("cvt", (u64)(long)(-a * 4.0) + (u64)(f * 2));
  union { double d; u64 u; } nan = { .d = z / z };
  hex("nan", nan.u);
  hex("cmp", (a > b) + 2 * (nan.d == nan.d) + 4 * (nan.d != nan.d));
  // the sign of an exact zero: -6 + 2 * 3, 6 - 2 * 3, -(-6) - 2 * 3 and -6 + 2 * 3 are +0 in all four
  // instructions, in the interpreter and in a module (which has to negate the operand, not the result)
  volatile double six = 6.0, two = 2.0, three = 3.0;
  volatile float six4 = 6.0f, two4 = 2.0f, three4 = 3.0f;
  u64 zero = 0;
  for (int i = 0; i < 3000; i++) {
    union { double d; u64 u; } r[4];
    union { float f; u32 u; } q[4];
    double p6 = six, m6 = -six, n = two, m = three;
    float p4 = six4, m4 = -six4, n4 = two4, k4 = three4;
    __asm__ volatile("fmadd %d0, %d4, %d5, %d7\n fmsub %d1, %d4, %d5, %d6\n fnmadd %d2, %d4, %d5, %d7\n fnmsub %d3, %d4, %d5, %d6"
      : "=&w"(r[0].d), "=&w"(r[1].d), "=&w"(r[2].d), "=&w"(r[3].d) : "w"(n), "w"(m), "w"(p6), "w"(m6));
    __asm__ volatile("fmadd %s0, %s4, %s5, %s7\n fmsub %s1, %s4, %s5, %s6\n fnmadd %s2, %s4, %s5, %s7\n fnmsub %s3, %s4, %s5, %s6"
      : "=&w"(q[0].f), "=&w"(q[1].f), "=&w"(q[2].f), "=&w"(q[3].f) : "w"(n4), "w"(k4), "w"(p4), "w"(m4));
    for (int j = 0; j < 4; j++) zero |= (r[j].u >> 63) << j | (u64)(q[j].u >> 31) << (4 + j) | (r[j].u << 1) | (u64)(q[j].u << 1) << 8;
  }
  hex("zero", zero);
  // FPCR.FZ: a denormal operand is an input denormal (IDC) also beside a NaN, in FADD and in a comparison
  u64 all = ~0ul, any = 0;
  for (int i = 0; i < 3000; i++) {
    u64 one = 1, dn = 0x7ff8000000000000ul, sn = 0x7fc00000, r0, r1, r2, r3;
    __asm__ volatile("mov x9, #0x01000000\n msr fpcr, x9\n fmov d16, %4\n fmov d17, %5\n fmov s18, %w4\n fmov s19, %w6\n"
      " msr fpsr, xzr\n fadd d20, d16, d17\n mrs %0, fpsr\n msr fpsr, xzr\n fadd s20, s18, s19\n mrs %1, fpsr\n"
      " msr fpsr, xzr\n fcmp d17, d16\n mrs %2, fpsr\n msr fpsr, xzr\n fcmpe s18, s19\n mrs %3, fpsr\n msr fpsr, xzr\n msr fpcr, xzr"
      : "=&r"(r0), "=&r"(r1), "=&r"(r2), "=&r"(r3) : "r"(one), "r"(dn), "r"(sn) : "x9", "v16", "v17", "v18", "v19", "v20", "cc");
    u64 v = r0 | r1 << 8 | r2 << 16 | r3 << 24;
    all &= v; any |= v;
  }
  hex("idc", (all & 0xffffffff) << 32 | any);
}

#include <arm_neon.h>

__attribute__((optimize("no-tree-loop-distribute-patterns"))) void *memset(void *d, int c, unsigned long n)
{
  unsigned char *p = d;
  while (n--) *p++ = (unsigned char)c;
  return d;
}

__attribute__((optimize("no-tree-loop-distribute-patterns"))) void *memcpy(void *d, const void *s, unsigned long n)
{
  unsigned char *p = d;
  const unsigned char *q = s;
  while (n--) *p++ = *q++;
  return d;
}

// memory: fill, copy, a walk through a permutation, a byte histogram
static u32 membuf[1 << 18], membuf2[1 << 18];
static void mem(u64 n)
{
  u64 acc = 0;
  u32 x = 1;
  for (u64 i = 0; i < 1 << 18; i++) { x = x * 1664525 + 1013904223; membuf[i] = x; }
  for (u64 p = 0; p < n; p++) {
    for (u64 i = 0; i < 1 << 18; i++) membuf2[i] = membuf[i] + (u32)p;
    u32 j = (u32)p;
    for (u64 i = 0; i < 1 << 16; i++) { j = membuf2[j & 0x3ffff] ^ (j >> 3); acc += j; }
    static u32 hist[256];
    const unsigned char *b = (const unsigned char *)membuf2;
    for (u64 i = 0; i < 1 << 18; i++) hist[b[i]]++;
    acc ^= hist[p & 255];
  }
  hex("mem", acc);
}

static void fploop(u64 n)
{
  double acc = 0, x = 1.000001;
  float f = 1.5f;
  for (u64 i = 1; i <= n; i++) {
    double t = (double)i * 0.001;
    double poly = ((((0.1 * t + 0.25) * t - 0.5) * t + 0.75) * t - 1.0) * t + 2.0;
    acc += poly / (1.0 + t * t) + __builtin_fabs(x - t);
    x = x * 1.0000001 + 1e-9;
    f = f * 0.999f + (float)t * 0.001f;
    if ((i & 1023) == 0) acc += (double)(long)(acc * 0.5) * 1e-6;
  }
  union { double d; u64 u; } v = { acc + (double)f };
  hex("fploop", v.u);
}

static float na[1 << 14], nb[1 << 14];
static unsigned char nc[1 << 16], nd[1 << 16];
static void neon(u64 n)
{
  for (int i = 0; i < 1 << 14; i++) { na[i] = (float)i * 0.5f; nb[i] = (float)(i & 255) * 0.25f; }
  for (int i = 0; i < 1 << 16; i++) { nc[i] = (unsigned char)(i * 7); nd[i] = (unsigned char)(i * 13 >> 2); }
  u64 acc = 0;
  for (u64 p = 0; p < n; p++) {
    float32x4_t k = vdupq_n_f32(0.5f + (float)p * 0.001f), s = vdupq_n_f32(0);
    for (int i = 0; i < 1 << 14; i += 4) {
      float32x4_t a = vld1q_f32(na + i), b = vld1q_f32(nb + i);
      b = vfmaq_f32(b, a, k);
      s = vaddq_f32(s, vmulq_f32(b, vdupq_n_f32(1e-6f)));
      vst1q_f32(nb + i, vminq_f32(b, vdupq_n_f32(1e6f)));
    }
    uint32x4_t sum = vdupq_n_u32(0);
    for (int i = 0; i < 1 << 16; i += 16) {
      uint8x16_t a = vld1q_u8(nc + i), b = vld1q_u8(nd + i);
      uint8x16_t d = vabdq_u8(a, b);
      sum = vpadalq_u16(sum, vpaddlq_u8(d));
      vst1q_u8(nc + i, veorq_u8(a, vshrq_n_u8(d, 1)));
    }
    acc += vaddvq_u32(sum) + (u64)(vaddvq_f32(s) * 1000.0f);
  }
  hex("neon", acc);
}

// several loads and stores through one base register, at every offset around the end of a
// page: the JIT checks them as one access
u64 grp(u64 *p, u64 v);
__asm__(".globl grp\ngrp:\n"
  " stp x1, x1, [x0]\n add x2, x1, #1\n stp x2, x1, [x0, #16]\n str x2, [x0, #32]\n"
  " ldp x3, x4, [x0, #8]\n ldr x5, [x0, #24]\n ldr w6, [x0, #36]\n ldp x7, x8, [x0], #16\n"
  " ldr x9, [x0, #16]\n str x9, [x0, #-8]!\n ldr x10, [x0, #-8]\n ldr x11, [x0]\n"
  " add x3, x3, x4, lsl #1\n add x3, x3, x5, lsl #2\n add x3, x3, x6, lsl #3\n add x3, x3, x7, lsl #4\n"
  " add x3, x3, x8, lsl #5\n add x3, x3, x9, lsl #6\n add x3, x3, x10, lsl #7\n add x0, x3, x11, lsl #8\n ret\n");
static void group(void)
{
  char *b = map(3 * 4096, 3);
  u64 bad = 0, acc = 0;
  for (u64 round = 0; round < 3; round++)
    for (u64 off = 4096 - 64; off < 4096 + 16; off++) {
      u64 v = (round << 40) + (off << 33) + off * 0x9e3779b97f4a7c15ull, w = v + 1;
      u64 r = grp((u64 *)(b + off), v);
      bad += r != v + (w << 1) + (v << 2) + ((w >> 32) << 3) + (v << 4) + (v << 5) + (w << 6) + (v << 7) + (w << 8);
      acc = acc * 31 + r;
    }
  hex("bad", bad);
  hex("group", acc);
}

// instructions that a module leaves to the code of the interpreter, in loops so short that
// their registers live in locals of the module
u64 hlp(u64 *p, u64 n, u64 *out);
__asm__(".globl hlp\nhlp:\n"
  " mov w3, #-1\n mov x4, #0\n mov x9, x0\n mov x10, x1\n"
  "1: ldr x5, [x0], #8\n crc32cx w3, w3, x5\n crc32b w4, w4, w5\n subs x1, x1, #1\n b.ne 1b\n"
  " mov x0, x9\n mov x1, x10\n mov x6, #0\n"
  "2: ldr d0, [x0], #8\n cnt v0.8b, v0.8b\n addv b0, v0.8b\n umov w7, v0.b[0]\n add x6, x6, x7\n subs x1, x1, #1\n b.ne 2b\n"
  " mov x0, x9\n mov x1, x10\n movi v2.16b, #0\n"
  "3: ldr q0, [x0]\n ldr x7, [x0], #8\n and x7, x7, #0x0f0f0f0f0f0f0f0f\n fmov d1, x7\n tbl v1.16b, {v0.16b}, v1.16b\n eor v2.16b, v2.16b, v1.16b\n subs x1, x1, #1\n b.ne 3b\n"
  " fmov x7, d2\n str x4, [x2]\n str x6, [x2, #8]\n str x7, [x2, #16]\n mov w0, w3\n ret\n");
static void helper(void)
{
  static u64 d[258], out[3];
  u64 bad = 0, acc = 0;
  for (u64 round = 0; round < 40; round++) {
    u64 c = 0xffffffff, c8 = 0, pop = 0;
    for (int i = 0; i < 258; i++)
      d[i] = (round + 1) * 0x9e3779b97f4a7c15ull * (i + 1) ^ (d[i] >> 7);
    for (int i = 0; i < 256; i++) {
      u64 v = d[i];
      for (int b = 0; b < 64; b++, v >>= 1) {
        c = (c ^ (v & 1)) & 1 ? (c >> 1) ^ 0x82f63b78 : c >> 1;
        pop += v & 1;
      }
      v = d[i] & 0xff;
      for (int b = 0; b < 8; b++, v >>= 1)
        c8 = (c8 ^ (v & 1)) & 1 ? (c8 >> 1) ^ 0xedb88320 : c8 >> 1;
    }
    u64 r = hlp(d, 256, out);
    bad += (r != c) + (out[0] != c8) + (out[1] != pop);
    acc = acc * 31 + r + out[0] + out[1] + out[2];
  }
  hex("bad", bad);
  hex("helper", acc);
}

// Small functions without a jump: the JIT compiles their instructions in the place of the
// call. In a page of their own, called with BL and BLR; a load or a store in them misses the
// TLB (new pages), one writes what it read before its load (that one stays a call), one reads
// relative to its pc, and the flags of the caller go through one that leaves them alone. One is
// a stub of the PLT: it jumps to a function whose address the program changes now and then.
unsigned int lf_word = 0x1234567;
u64 (*volatile lf_got[2])(u64, u64);
u64 lf_get(u64 *p);
u64 lf_add(u64 a, u64 b);
u64 lf_put(u64 *p, u64 v);
u64 lf_lt(u64 a, u64 b);
u64 lf_two(u64 **p, u64 i);
u64 lf_inc(u64 *p);
u64 lf_adr(void);
u64 lf_flags(u64 a, u64 b);
u64 lf_near(u64 a);
u64 lf_reg(u64 *p);
u64 lf_plt(u64 a, u64 b);
u64 lf_other(u64 a, u64 b);
u64 lf_lib(u64 a, u64 b);
__asm__(".pushsection .text.leaf,\"ax\"\n.balign 4096\n"
  ".globl lf_get\nlf_get:\n nop\n ldr x0, [x0, #8]\n ret\n"
  ".globl lf_add\nlf_add:\n add x0, x0, x1\n ret\n"
  ".globl lf_put\nlf_put:\n str x1, [x0]\n add x0, x1, #1\n ret\n"
  ".globl lf_lt\nlf_lt:\n cmp x0, x1\n cset w0, lt\n ret\n"
  ".globl lf_two\nlf_two:\n ldr x2, [x0]\n ldr x0, [x2, x1, lsl #3]\n ret\n"
  ".globl lf_inc\nlf_inc:\n add x0, x0, #8\n ldr x0, [x0]\n ret\n"
  ".globl lf_adr\nlf_adr:\n adrp x0, lf_word\n ldr w0, [x0, :lo12:lf_word]\n ret\n"
  ".globl lf_plt\nlf_plt:\n adrp x16, lf_got + 8\n ldr x17, [x16, :lo12:lf_got + 8]\n add x16, x16, :lo12:lf_got + 8\n br x17\n"
  ".balign 4096\n"
  ".globl lf_lib\nlf_lib:\n mov x9, x30\n cmp x0, x1\n bl lf_plt\n csel x0, x0, x1, lt\n cinc x0, x0, hi\n sub x16, x16, x17\n add x0, x0, x16\n"
  " sub x10, x30, x9\n add x0, x0, x10\n ret x9\n"
  ".globl lf_flags\nlf_flags:\n mov x9, x30\n cmp x0, x1\n bl lf_add\n csel x0, x0, x1, lt\n cinc x0, x0, hi\n ret x9\n"
  ".globl lf_reg\nlf_reg:\n mov x9, x30\n adr x8, 2f\n blr x8\n ret x9\n2: mov x8, #5\n ldr x0, [x0, #8]\n ret\n"
  ".globl lf_other\nlf_other:\n sub x0, x1, x0, lsl #2\n ret\n"
  ".globl lf_near\nlf_near:\n mov x9, x30\n bl 1f\n bl 1f\n ret x9\n1: add x0, x0, #3\n ret\n"
  ".balign 4096\n.popsection\n");
static void leaf(void)
{
  u64 acc = 0;
  u64 *b = map(512 * 4096, 3), *c = map(512 * 4096, 3);
  u64 *tab[1] = { c };
  // two pages with the same entry of the TLB: an access of one makes the next of the other miss
  volatile u64 *e = map(65 << 20, 3), *e2 = e + (64 << 20) / 8;
  u64 *tab2[1] = { (u64 *)e };
  u64 (*volatile f)(u64, u64) = lf_add;
  for (u64 i = 0; i < 3000; i++) {
    u64 *p = b + (i / 6) * 512 + (i % 6) * 8;
    if ((i / 6) & 1) acc += lf_get(p);
    acc += lf_put(p + 1, i * 7);
    acc = acc * 31 + lf_get(p);
    acc += lf_add(acc, i) ^ lf_lt(i, acc & 0xfff);
    acc += lf_two(tab, (i / 6) * 512 + (i & 1)) + lf_inc(p) + lf_adr();
    acc += lf_flags(i, acc & 0xffff) + lf_near(i);
    if (i % 100 == 99) f = f == lf_add ? lf_lt : lf_add;
    lf_got[1] = i % 700 < 500 ? lf_add : lf_other;
    acc += lf_plt(i, acc & 0xffff) + lf_lib(i, acc & 0xfff);
    acc += f(i, acc & 0xff);
    c[(i / 6) * 512] = i;
    e[1] = 111 + i; e[2] = 222 + i;
    e2[0] = i;
    acc += lf_inc((u64 *)e);
    e2[0] = i;
    acc = acc * 3 + lf_get((u64 *)e);
    e2[0] = i;
    acc += lf_two(tab2, 2);
    e2[0] = i;
    acc += lf_put((u64 *)e + 3, acc) + e[3];
    e2[0] = i;
    acc += lf_reg((u64 *)e);
  }
  hex("leaf", acc);
}

// A small function of another page that a module has in the place of its call, and that changes
// then: the program writes it (IC IVAU), or its address gets a new mapping. Two functions whose
// instructions give `leaf_hash` of the JIT the same number (mode 0, 2, 3) and two that do not.
u64 st_fn(void);
__asm__(".pushsection .stale,\"awx\"\n.balign 4096\n"
  ".globl st_fn\nst_fn:\n movz x0, #127\n add x0, x0, #1\n ret\n"
  ".balign 4096\n.popsection\n");
static void stale(u64 mode)
{
  if (mode == 5) {
    // through BL, a function of the program itself: 128, then 26491 with the same number
    u64 acc = 0, first = 0;
    for (int i = 0; i < 6000; i++) {
      if (i == 3000) {
        *(volatile u32 *)st_fn = 0xd28cef40;  // movz x0, #26490
        __asm__ volatile("dc cvau, %0\n dsb ish\n ic ivau, %0\n dsb ish\n isb" : : "r"(st_fn));
      }
      u64 v = st_fn();
      if (i >= 3000 && i < 3004) first = first << 16 | v;
      acc += v;
    }
    hex("first", first);
    hex("stale", acc);
    return;
  }
  u32 *m = map(4096, 7);
  u64 (*volatile f)(void) = (u64 (*)(void))m;
  u32 a = mode == 1 || mode == 4 ? 128 : 4449, b = mode == 1 || mode == 4 ? 26491 : 13378;
  m[0] = 0x52800000 | a << 5;  // mov w0, #a
  m[1] = 0xd65f03c0;           // ret
  __asm__ volatile("ic ivau, %0\n dsb ish\n isb" : : "r"(m));
  u64 acc = 0, first = 0;
  for (int i = 0; i < 6000; i++) {
    if (i == 3000) {
      if (mode >= 2) {
        sys(SYS_munmap, (long)m, 4096, 0, 0, 0, 0);
        sys(SYS_mmap, (long)m, 4096, 7, 0x32, -1, 0);
        m[1] = 0xd65f03c0;
      }
      m[0] = 0x52800000 | b << 5;
      if (mode != 2 && mode != 4) __asm__ volatile("ic ivau, %0\n dsb ish\n isb" : : "r"(m));
    }
    u64 v = f();
    if (i >= 3000 && i < 3004) first = first << 16 | v;
    acc += v;
  }
  hex("first", first);
  hex("stale", acc);
}

// Many changes of FPCR use up the numbers of the cells of the JIT, and the cells start
// again: a module must still find its blocks then. Two functions with a jump (so they stay
// calls) in a page of their own, the second is not the first block of its module.
u64 gn_a(u64 a);
u64 gn_b(u64 a);
__asm__(".pushsection .text.gens,\"ax\"\n.balign 4096\n"
  ".globl gn_a\ngn_a:\n cbz x0, 1f\n add x0, x0, #1\n1: add x0, x0, #1\n ret\n"
  ".globl gn_b\ngn_b:\n cbz x0, 1f\n add x0, x0, #2\n1: add x0, x0, #3\n ret\n"
  ".balign 4096\n.popsection\n");
static void gens(void)
{
  u64 acc = 0;
  for (u64 i = 0; i < 40000; i++) {
    __asm__ volatile("msr fpcr, %0" : : "r"((i & 1) << 22));
    acc = acc * 5 + gn_a(i & 3) + gn_b(acc & 1);
  }
  __asm__ volatile("msr fpcr, xzr");
  hex("gens", acc);
}

// A module leaves an instruction in the middle of a block to the interpreter (here an
// addition with an infinite result) in every round, and is entered again at the head of the
// loop.
u64 bl_loop(u64 n, double inf);
__asm__(".pushsection .text.bails,\"ax\"\n.balign 4096\n"
  ".globl bl_loop\nbl_loop:\n mov x2, #0\n"
  "1: add x2, x2, #3\n eor x2, x2, x0\n fadd d1, d0, d0\n add x2, x2, x2, lsr #7\n subs x0, x0, #1\n b.ne 1b\n"
  " fmov x1, d1\n add x0, x2, x1, lsr #52\n ret\n"
  ".balign 4096\n.popsection\n");
static void bails(void)
{
  volatile double zero = 0;
  hex("bails", bl_loop(5000, 1 / zero));
}

// The flags at a fault. A module leaves a load whose page is not there to the interpreter,
// which reports the fault. The module keeps the flags in a local and writes them to the state
// before such a load when a later instruction of the module, or anything outside of it, may
// read them (fl_live: the cset). Flags that the module itself writes again first (fl_dead: the
// subs) are not written, so the state that the kernel saves at the fault has older ones.
// The load reads the second page while x0 >= 4096 and the first, untouched one after that.
u64 fl_live(u64 n, u8 *p);
u64 fl_dead(u64 n, u8 *p);
__asm__(".pushsection .text.flags,\"ax\"\n.balign 4096\n"
  ".globl fl_live\nfl_live:\n mov x6, #0\n"
  "1: lsr x5, x0, #12\n lsl x5, x5, #12\n cmp x6, x6\n ldr x2, [x1, x5]\n cset x3, eq\n"
  " add x6, x6, x2\n add x6, x6, x3\n subs x0, x0, #1\n b.ne 1b\n mov x0, x6\n ret\n"
  ".balign 4096\n"
  ".globl fl_dead\nfl_dead:\n mov x6, #0\n"
  "1: lsr x5, x0, #12\n lsl x5, x5, #12\n cmp x6, x6\n ldr x2, [x1, x5]\n"
  " add x6, x6, x2\n subs x0, x0, #1\n b.ne 1b\n mov x0, x6\n ret\n"
  ".balign 4096\n.popsection\n");
static void flags(int live)
{
  u8 *m = map(2 * 4096, 3);
  m[4096] = 7;
  hex("flags", live ? fl_live(4096 + 3000, m) : fl_dead(4096 + 3000, m));
}

// Jumps to addresses that are none, out of compiled code: each one is reported to the test as a signal,
// which resumes at x30. The cells of the JIT (`mmu::XGEN`, `leaf_mark`) have more in them than an address:
// the number of the address space in the bits 48 and up, and the number of a function that is in the
// place of its call. An empty cell, an old one or the one of such a call must not fit. 100 functions
// with a call and 140 with a jump: they share the 128 cells of the page.
u64 wl_call(u64, u64), wl_jump(u64, u64), wl_first(u64, u64), wl_stx(u64, u64);
__asm__(".pushsection .text.wild,\"ax\"\n.balign 4096\n"
  ".globl wl_first\nwl_first:\n br x1\n br x1\n.globl wl_stx\nwl_stx:\n ldxrb w2, [x0]\n stxrh w1, w2, [x0]\n ret\n"
  ".globl wl_call\nwl_call:\n.rept 100\n mov x13, x30\n blr x1\n ret x13\n.endr\n"
  ".globl wl_jump\nwl_jump:\n.rept 140\n br x1\n.endr\n"
  ".balign 4096\n.popsection\n");
static u64 wl_go(u64 (*f)(u64, u64), u64 x0, u64 to)
{
  register u64 a __asm__("x0") = x0, b __asm__("x1") = to;
  __asm__ volatile("blr %2" : "+r"(a), "+r"(b) : "r"(f) : "x2", "x13", "x30", "cc", "memory");
  return a;
}
#define CALL(i) (u64 (*)(u64, u64))((u32 *)wl_call + 3 * ((i) % 100))
#define JUMP(i) (u64 (*)(u64, u64))((u32 *)wl_jump + (i) % 140)
static void wild(void)
{
  u32 *m = map(2 * 4096, 7), *c = m + 1024, hash = 0x811c9dc5;
  u64 b = (u64)m, jumps = 0, sum = 0;
  m[0] = 0x91000400; m[1] = 0xd65f03c0;                   // add x0, x0, #1; ret
  for (int i = 0; i < 1024; i += 2) { c[i] = 0x91000800; c[i + 1] = 0xd65f03c0; }  // add x0, x0, #2; ret
  __asm__ volatile("ic ivau, %0\n ic ivau, %1\n dsb ish\n isb" : : "r"(m), "r"(c));
  for (int i = 0; i < 2; i++) { hash = (hash ^ m[i]) * 0x01000193; hash ^= hash >> 15; }  // `leaf_hash`
  u64 mark = (u64)(hash << 5 | 2) << 16 | 1;
  // cells that nobody wrote, and 0 is no address either
  for (u64 k = 0; k < 10; k++) for (u64 n = 1; n < 300; n++, jumps++) wl_go((void *)((u32 *)wl_first + (n & 1)), 0, n << 48);
  for (u64 r = 0; r < 60; r++) {
    for (u64 i = 0; i < 140; i++) sum += wl_go(JUMP(i), i, (u64)c);
    for (u64 i = 0; i < 100; i++) sum += wl_go(CALL(i), i, b);
  }
  for (u64 r = 0; r < 140; r++) {
    // the cell of a call
    for (u64 i = 0; i < 100; i++) sum += wl_go(CALL(i), i, b);
    wl_go(JUMP(r), 0, b ^ mark); jumps++;
    // the cell of a jump
    for (u64 i = 0; i < 140; i++) sum += wl_go(JUMP(i), i, (u64)c);
    wl_go(CALL(r), 0, (u64)c ^ mark); jumps++;
  }
  for (u64 n = 1; n < 256; n++) {
    wl_go(JUMP(n), 0, (u64)c ^ n << 48); jumps++;
    for (u64 i = 0; i < 100; i++) sum += wl_go(CALL(i), i, b);
    wl_go(CALL(n), 0, b ^ n << 48); jumps++;
  }
  for (u64 i = 0; i < 3000; i++, jumps++) wl_go(wl_stx, (u64)&hash + 1, 0);  // not aligned
  hex("wild", jumps);
  hex("sum", sum);
}

int main(int argc, char **argv)
{
  const char *m = argc > 1 ? argv[1] : "hello";
  u64 n = argc > 2 ? num(argv[2]) : 0;
  // the seed of work and mix: the pid, or a number for a result that can be compared
  seed = argc > 3 ? num(argv[3]) : (u64)sys(SYS_getpid, 0, 0, 0, 0, 0, 0);
  if (eq(m, "hello")) hello();
  else if (eq(m, "fault")) fault();
  else if (eq(m, "atomic")) atomic();
  else if (eq(m, "code")) code();
  else if (eq(m, "group")) group();
  else if (eq(m, "helper")) helper();
  else if (eq(m, "leaf")) leaf();
  else if (eq(m, "stale")) stale(n);
  else if (eq(m, "gens")) gens();
  else if (eq(m, "bails")) bails();
  else if (eq(m, "wild")) wild();
  else if (eq(m, "flags")) flags(n != 0);
  else if (eq(m, "mix")) mix(n);
  else if (eq(m, "undef")) undef();
  else if (eq(m, "tag")) tag();
  else if (eq(m, "fp")) fp();
  else if (eq(m, "work")) hex("work", work(n));
  else if (eq(m, "mem")) mem(n);
  else if (eq(m, "fploop")) fploop(n);
  else if (eq(m, "neon")) neon(n);
  else if (eq(m, "getpid")) { u64 s = 0; for (u64 i = 0; i < n; i++) s += sys(SYS_getpid, 0, 0, 0, 0, 0, 0); hex("getpid", s); }
  return 0;
}

__asm__(".globl _start\n_start:\n mov x29, #0\n mov x30, #0\n ldr x0, [sp]\n add x1, sp, #8\n bl main\n mov x8, #93\n svc #0\n");
