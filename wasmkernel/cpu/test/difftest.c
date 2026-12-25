// SPDX-License-Identifier: MIT
// The harness of the differential test: one static AArch64 program without a
// libc. It reads cases from stdin, runs each instruction with a state made
// from the seed of the case, and prints a hash of the state after it (or all
// of the state with -f). The same binary runs on the CPU under test, on
// qemu-aarch64 and on real hardware; the outputs must be equal.
//
// A case is 16 bytes: instruction, flags, seed (see difftest.mjs).
typedef unsigned long u64;
typedef unsigned int u32;
typedef unsigned short u16;
typedef unsigned char u8;

#define STATE 0x10000000ul
#define CODE 0x20000000ul
#define ST_SP 0xf8
#define ST_NZCV 0x100
#define ST_FPCR 0x108
#define ST_FPSR 0x110
#define ST_PATH 0x118
#define ST_V 0x120
#define ST_BUF 0x800
#define BUF_SIZE 1024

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

extern char tmpl_start[], tmpl_insn[], tmpl_end[], sig_handler[] __attribute__((visibility("hidden")));
#pragma GCC visibility push(hidden)
extern char tmpl_start[], tmpl_insn[], tmpl_end[], sig_handler[];
#pragma GCC visibility pop
__asm__(
"	.text\n"
"	.balign 4\n"
"	.globl tmpl_start, tmpl_insn, tmpl_end, sig_handler\n"
"	.hidden tmpl_start, tmpl_insn, tmpl_end, sig_handler\n"
"tmpl_start:\n"
"	add x1, x0, #0x400\n	stp x19, x20, [x1, #0x0]\n	stp x21, x22, [x1, #0x10]\n	stp x23, x24, [x1, #0x20]\n"
"	stp x25, x26, [x1, #0x30]\n	stp x27, x28, [x1, #0x40]\n	stp x29, x30, [x1, #0x50]\n"
"	mov x2, sp\n	str x2, [x1, #0x60]\n"
"	ldr x1, [x0, #0x108]\n	msr fpcr, x1\n	ldr x1, [x0, #0x110]\n	msr fpsr, x1\n"
"	ldr x1, [x0, #0x100]\n	msr nzcv, x1\n"
"	add x1, x0, #0x120\n"
"	ldp q0, q1, [x1]\n	ldp q2, q3, [x1, #32]\n	ldp q4, q5, [x1, #64]\n	ldp q6, q7, [x1, #96]\n"
"	ldp q8, q9, [x1, #128]\n	ldp q10, q11, [x1, #160]\n	ldp q12, q13, [x1, #192]\n	ldp q14, q15, [x1, #224]\n"
"	ldp q16, q17, [x1, #256]\n	ldp q18, q19, [x1, #288]\n	ldp q20, q21, [x1, #320]\n	ldp q22, q23, [x1, #352]\n"
"	ldp q24, q25, [x1, #384]\n	ldp q26, q27, [x1, #416]\n	ldp q28, q29, [x1, #448]\n	ldp q30, q31, [x1, #480]\n"
"	ldr x1, [x0, #0xf8]\n	mov sp, x1\n"
"	ldp x2, x3, [x0, #16]\n	ldp x4, x5, [x0, #32]\n	ldp x6, x7, [x0, #48]\n	ldp x8, x9, [x0, #64]\n"
"	ldp x10, x11, [x0, #80]\n	ldp x12, x13, [x0, #96]\n	ldp x14, x15, [x0, #112]\n	ldp x16, x17, [x0, #128]\n"
"	ldp x18, x19, [x0, #144]\n	ldp x20, x21, [x0, #160]\n	ldp x22, x23, [x0, #176]\n	ldp x24, x25, [x0, #192]\n"
"	ldp x26, x27, [x0, #208]\n	ldp x28, x29, [x0, #224]\n	ldr x30, [x0, #240]\n"
"	ldp x0, x1, [x0]\n"
"tmpl_insn:\n"
"	nop\n"
"	b 1f\n"
"	b 2f\n"
"1:	msr tpidr_el0, x0\n	mov x0, #0x10000000\n	str x1, [x0, #8]\n	mov x1, #0\n	b 3f\n"
"2:	msr tpidr_el0, x0\n	mov x0, #0x10000000\n	str x1, [x0, #8]\n	mov x1, #1\n"
"3:	str x1, [x0, #0x118]\n"
"	stp x2, x3, [x0, #16]\n	stp x4, x5, [x0, #32]\n	stp x6, x7, [x0, #48]\n	stp x8, x9, [x0, #64]\n"
"	stp x10, x11, [x0, #80]\n	stp x12, x13, [x0, #96]\n	stp x14, x15, [x0, #112]\n	stp x16, x17, [x0, #128]\n"
"	stp x18, x19, [x0, #144]\n	stp x20, x21, [x0, #160]\n	stp x22, x23, [x0, #176]\n	stp x24, x25, [x0, #192]\n"
"	stp x26, x27, [x0, #208]\n	stp x28, x29, [x0, #224]\n	str x30, [x0, #240]\n"
"	mrs x1, tpidr_el0\n	str x1, [x0]\n"
"	mov x1, sp\n	str x1, [x0, #0xf8]\n"
"	mrs x1, nzcv\n	str x1, [x0, #0x100]\n	mrs x1, fpsr\n	str x1, [x0, #0x110]\n"
"	add x1, x0, #0x120\n"
"	stp q0, q1, [x1]\n	stp q2, q3, [x1, #32]\n	stp q4, q5, [x1, #64]\n	stp q6, q7, [x1, #96]\n"
"	stp q8, q9, [x1, #128]\n	stp q10, q11, [x1, #160]\n	stp q12, q13, [x1, #192]\n	stp q14, q15, [x1, #224]\n"
"	stp q16, q17, [x1, #256]\n	stp q18, q19, [x1, #288]\n	stp q20, q21, [x1, #320]\n	stp q22, q23, [x1, #352]\n"
"	stp q24, q25, [x1, #384]\n	stp q26, q27, [x1, #416]\n	stp q28, q29, [x1, #448]\n	stp q30, q31, [x1, #480]\n"
"	msr fpcr, xzr\n	add x2, x0, #0x400\n"
"	ldp x19, x20, [x2, #0x0]\n	ldp x21, x22, [x2, #0x10]\n	ldp x23, x24, [x2, #0x20]\n"
"	ldp x25, x26, [x2, #0x30]\n	ldp x27, x28, [x2, #0x40]\n	ldp x29, x30, [x2, #0x50]\n"
"	ldr x1, [x2, #0x60]\n	mov sp, x1\n"
"	mov x0, #0\n	ret\n"
"tmpl_end:\n"
// a signal ends the case: back to the caller of the template with the signal number
"sig_handler:\n"
"	mov x2, #0x10000000\n	add x2, x2, #0x400\n	msr fpcr, xzr\n"
"	ldp x19, x20, [x2, #0x0]\n	ldp x21, x22, [x2, #0x10]\n	ldp x23, x24, [x2, #0x20]\n"
"	ldp x25, x26, [x2, #0x30]\n	ldp x27, x28, [x2, #0x40]\n	ldp x29, x30, [x2, #0x50]\n"
"	ldr x1, [x2, #0x60]\n	mov sp, x1\n	ret\n"
);

static u64 rng_state;
static u64 rnd(void)
{
  u64 x = rng_state;
  x ^= x >> 12; x ^= x << 25; x ^= x >> 27;
  rng_state = x;
  return x * 0x2545f4914f6cdd1dul;
}

static u64 special_int(void)
{
  u64 r = rnd();
  switch (r & 15) {
  case 0: return 0;
  case 1: return 1;
  case 2: return -1ul;
  case 3: return 0x8000000000000000ul;
  case 4: return 0x7ffffffffffffffful;
  case 5: return 0x80000000ul;
  case 6: return 0x7ffffffful;
  case 7: return 0xfffffffful;
  case 8: return (r >> 8) & 0xff;
  case 9: return -((r >> 8) & 0xff);
  case 10: return (r >> 8) & 0xffff;
  case 11: return 1ul << ((r >> 8) & 63);
  case 12: return (r >> 8) & 63;
  default: return rnd();
  }
}

// a value of a format with mbits and ebits: the interesting ones often
static u64 fp_value(int mbits, int ebits)
{
  u64 r = rnd(), emax = (1ul << ebits) - 1, bias = emax >> 1, mmask = (1ul << mbits) - 1, e, m;
  switch ((r >> 4) & 15) {
  case 0: e = 0; break;
  case 1: e = emax; break;
  case 2: e = 1; break;
  case 3: e = emax - 1; break;
  case 4: e = bias + mbits; break;
  case 5: e = bias + 31 + ((r >> 20) & 1) * 32 + ((r >> 21) & 3) - 1; break;
  case 6: e = bias - 1; break;
  case 7: e = bias + ((r >> 20) & 15); break;
  case 8: e = (r >> 20) & emax; break;
  default: e = bias - 4 + ((r >> 20) & 7); break;
  }
  switch ((r >> 8) & 7) {
  case 0: m = 0; break;
  case 1: m = 1; break;
  case 2: m = 1ul << (mbits - 1); break;
  case 3: m = mmask; break;
  case 4: m = (1ul << (mbits - 1)) | ((r >> 32) & 3); break;
  case 5: m = (rnd() & mmask) >> ((r >> 32) % mbits) << ((r >> 32) % mbits); break;
  default: m = rnd() & mmask; break;
  }
  return (r & 1) << (mbits + ebits) | e << mbits | m;
}

static u64 hash;
static void mix(u64 w) { hash = (hash ^ w) * 0x100000001b3ul; }

static char outbuf[1 << 16];
static u64 outlen;
static void flush(void) { if (outlen) sys(64, 1, (long)outbuf, outlen, 0, 0, 0); outlen = 0; }
static void put(const char *s) { while (*s) { if (outlen == sizeof outbuf) flush(); outbuf[outlen++] = *s++; } }
static void hex(u64 v, int digits)
{
  char b[17];
  for (int i = 0; i < digits; i++) b[i] = "0123456789abcdef"[(v >> (4 * (digits - 1 - i))) & 15];
  b[digits] = 0;
  put(b);
}

struct sigaction_k { void *handler; u64 flags; void *restorer; u64 mask; };

int main(int argc, char **argv)
{
  int full = argc > 1 && argv[1][0] == '-' && argv[1][1] == 'f';
  u64 *st = (u64 *)sys(222, STATE, 0x10000, 3, 0x32, -1, 0);
  u32 *code = (u32 *)sys(222, CODE, 0x10000, 7, 0x32, -1, 0);
  static u8 altstack[65536];
  u64 ss[3] = { (u64)altstack, 0, sizeof altstack };
  if ((u64)st != STATE || (u64)code != CODE) { put("mmap failed\n"); flush(); return 1; }
  sys(132, (long)ss, 0, 0, 0, 0, 0);
  // SA_SIGINFO | SA_ONSTACK | SA_NODEFER
  struct sigaction_k sa = { sig_handler, 0x4 | 0x08000000 | 0x40000000, 0, 0 };
  static const int sigs[] = { 4, 5, 7, 8, 11 };
  for (int i = 0; i < 5; i++) sys(134, sigs[i], (long)&sa, 0, 8, 0, 0);
  u64 words = (tmpl_end - tmpl_start) / 4, insn_at = (tmpl_insn - tmpl_start) / 4;
  for (u64 i = 0; i < words; i++) code[i] = ((u32 *)tmpl_start)[i];
  u8 *buf = (u8 *)st + ST_BUF;
  u64 n = 0;
  for (;;) {
    struct { u32 insn, flags; u64 seed; } c;
    u64 got = 0;
    while (got < sizeof c) {
      long r = sys(63, 0, (long)&c + got, sizeof c - got, 0, 0, 0);
      if (r <= 0) break;
      got += r;
    }
    if (got < sizeof c) break;
    rng_state = c.seed * 0x9e3779b97f4a7c15ul + 0x1234567;
    rnd();
    for (int i = 0; i < 31; i++) st[i] = (rnd() & 3) ? rnd() : special_int();
    st[ST_SP / 8] = STATE + ST_BUF + 512;
    st[ST_NZCV / 8] = (rnd() & 15) << 28;
    st[ST_FPCR / 8] = ((u64)((c.flags >> 20) & 3) << 22) | ((u64)((c.flags >> 22) & 1) << 24) | ((u64)((c.flags >> 23) & 1) << 25) | ((u64)((c.flags >> 24) & 1) << 19);
    st[ST_FPSR / 8] = 0;
    st[ST_PATH / 8] = 0;
    int kind = (c.flags >> 18) & 3;
    for (int i = 0; i < 64; i++) {
      u64 v;
      if (kind == 0 || (rnd() & 7) == 0) v = (rnd() & 3) ? rnd() : special_int();
      else if (kind == 3) v = fp_value(52, 11);
      else if (kind == 2) v = fp_value(23, 8) | fp_value(23, 8) << 32;
      else v = fp_value(10, 5) | fp_value(10, 5) << 16 | fp_value(10, 5) << 32 | fp_value(10, 5) << 48;
      st[ST_V / 8 + i] = v;
    }
    for (int i = 0; i < BUF_SIZE / 8; i++) ((u64 *)buf)[i] = rnd();
    if (c.flags & 1) st[(c.flags >> 1) & 31] = STATE + ST_BUF + 512 + (rnd() & 8);
    if (c.flags & (1 << 6)) st[(c.flags >> 7) & 31] = (rnd() & 3) ? (rnd() % 24) : -(rnd() % 24);
    if (c.flags & (1 << 12)) st[(c.flags >> 13) & 31] = CODE + (insn_at + 2) * 4;
    code[insn_at] = c.insn;
    __asm__ volatile("ic ivau, %0\n dsb ish\n isb" : : "r"(&code[insn_at]));
    long sig = ((long (*)(u64 *))code)(st);
    u64 fpsr_mask = (c.flags & (1 << 25)) ? 0x0800009f : 0x08000007;
    st[ST_FPSR / 8] &= fpsr_mask;
    if (full) {
      put("case "); hex(n, 8); put(" insn "); hex(c.insn, 8); put(" sig "); hex(sig, 2); put("\n");
      if (!sig) {
        for (int i = 0; i < 31; i++) { put("x"); hex(i, 2); put(" "); hex(st[i], 16); put("\n"); }
        put("sp  "); hex(st[ST_SP / 8], 16); put("\nnzcv "); hex(st[ST_NZCV / 8], 8); put("\nfpsr "); hex(st[ST_FPSR / 8], 8);
        put("\npath "); hex(st[ST_PATH / 8], 1); put("\n");
        for (int i = 0; i < 32; i++) { put("v"); hex(i, 2); put(" "); hex(st[ST_V / 8 + 2 * i + 1], 16); hex(st[ST_V / 8 + 2 * i], 16); put("\n"); }
        for (int i = 0; i < BUF_SIZE / 8; i += 4) {
          put("m"); hex(i * 8, 3);
          for (int j = 0; j < 4; j++) { put(" "); hex(((u64 *)buf)[i + j], 16); }
          put("\n");
        }
      }
    } else {
      hash = 0xcbf29ce484222325ul;
      mix(sig);
      if (!sig) {
        for (int i = 0; i < 32; i++) mix(st[i]);
        mix(st[ST_NZCV / 8]); mix(st[ST_FPSR / 8]); mix(st[ST_PATH / 8]);
        for (int i = 0; i < 64; i++) mix(st[ST_V / 8 + i]);
        for (int i = 0; i < BUF_SIZE / 8; i++) mix(((u64 *)buf)[i]);
      }
      hex(hash, 16); put("\n");
    }
    n++;
  }
  flush();
  return 0;
}

__asm__(".globl _start\n_start:\n mov x29, #0\n mov x30, #0\n ldr x0, [sp]\n add x1, sp, #8\n bl main\n mov x8, #93\n svc #0\n");
