// SPDX-License-Identifier: MIT
// Floats at the edge of the smallest normal number, with flush to zero (FPCR.FZ), without it, and with
// the default NaN: a line for each instruction with a hash of its results. QEMU prints the same.
typedef unsigned long u64;
typedef unsigned int u32;

#define SINGLE(X) \
  X("fmul v0.4s, v1.4s, v2.4s") X("fadd v0.4s, v1.4s, v2.4s") X("fsub v0.4s, v1.4s, v2.4s") X("fdiv v0.4s, v1.4s, v2.4s") \
  X("fmla v0.4s, v1.4s, v2.4s") X("fmls v0.4s, v1.4s, v2.s[1]") X("fmul v0.4s, v1.4s, v2.s[2]") X("fmax v0.4s, v1.4s, v2.4s") \
  X("fminnm v0.4s, v1.4s, v2.4s") X("fcmgt v0.4s, v1.4s, v2.4s") X("fcmeq v0.4s, v1.4s, #0.0") X("facge v0.4s, v1.4s, v2.4s") \
  X("fabd v0.4s, v1.4s, v2.4s") X("faddp v0.4s, v1.4s, v2.4s") X("fsqrt v0.4s, v1.4s") X("frintp v0.4s, v1.4s") \
  X("fcvtps v0.4s, v1.4s") X("fcvtl v0.2d, v1.2s") X("fcvtl2 v0.2d, v1.4s") X("fmaxnmv s0, v1.4s") X("faddp s0, v1.2s") \
  X("fmul s0, s1, s2") X("fadd s0, s1, s2") X("fsub s0, s1, s2") X("fdiv s0, s1, s2") X("fnmul s0, s1, s2") \
  X("fmadd s0, s1, s2, s3") X("fmsub s0, s1, s2, s3") X("fnmadd s0, s1, s2, s3") X("fmax s0, s1, s2") X("fminnm s0, s1, s2") \
  X("fcmp s1, s2") X("fcmp s1, #0.0") X("cmp xzr, xzr\n fccmp s1, s2, #3, eq") X("fsqrt s0, s1") X("fabs s0, s1") X("fneg s0, s1") \
  X("fcvt d0, s1") X("fcvt h0, s1") X("frintp s0, s1") X("frinta s0, s1") X("fcvtps w9, s1\n fmov s0, w9") X("fcvtzs s0, s1") \
  X("fabd s0, s1, s2") X("frecps v0.4s, v1.4s, v2.4s") X("frecpe s0, s1")
#define DOUBLE(X) \
  X("fmul v0.2d, v1.2d, v2.2d") X("fadd v0.2d, v1.2d, v2.2d") X("fsub v0.2d, v1.2d, v2.2d") X("fdiv v0.2d, v1.2d, v2.2d") \
  X("fmla v0.2d, v1.2d, v2.2d") X("fmla v0.2d, v1.2d, v2.d[1]") X("fcmge v0.2d, v1.2d, v2.2d") X("fcmlt v0.2d, v1.2d, #0.0") \
  X("fmin v0.2d, v1.2d, v2.2d") X("fsqrt v0.2d, v1.2d") X("fcvtms v0.2d, v1.2d") X("faddp d0, v1.2d") X("fcvtn v0.2s, v1.2d") \
  X("fmul d0, d1, d2") X("fadd d0, d1, d2") X("fsub d0, d1, d2") X("fdiv d0, d1, d2") X("fnmul d0, d1, d2") X("fmadd d0, d1, d2, d3") \
  X("fnmsub d0, d1, d2, d3") X("fmaxnm d0, d1, d2") X("fcmp d1, d2") X("fcmp d1, #0.0") X("cmp xzr, xzr\n fccmp d1, d2, #3, eq") \
  X("fsqrt d0, d1") X("fcvt s0, d1") X("frintm d0, d1") X("fcvtas x9, d1\n fmov d0, x9") X("fabd d0, d1, d2") X("frsqrte v0.2d, v1.2d")

#define NAME(insn) insn,
#define CASE(insn) \
  case __COUNTER__: \
    asm volatile("ld1 {v1.16b-v3.16b}, [%3]\n mov v0.16b, v3.16b\n " insn "\n mov %0, v0.d[0]\n mov %1, v0.d[1]\n mrs %2, nzcv" \
                  : "=&r"(r[0]), "=&r"(r[1]), "=&r"(r[2]) : "r"(v) : "v0", "v1", "v2", "v3", "x9", "cc", "memory"); \
    break;

static const char *const names[] = {SINGLE(NAME) DOUBLE(NAME)};
static const int singles = sizeof((const char *const[]){SINGLE(NAME)}) / sizeof(char *);

static void one(int op, const void *v, u64 r[3]) {
  switch (op) { SINGLE(CASE) DOUBLE(CASE) }
}

static u64 seed;
static u64 rnd(void) {
  seed ^= seed << 13;
  seed ^= seed >> 7;
  return seed ^= seed << 17;
}
// a number with this exponent, often the first or the last ones that have it
static u64 number(int bits, int e, int max, int kind) {
  u64 r = rnd(), all = (1ul << bits) - 1, m = kind == 0 ? all : kind == 1 ? 0 : kind == 2 ? r & 7 : kind == 3 ? (all & ~7ul) | (r & 7) : r & all;
  return (r >> 63) << (bits == 52 ? 63 : 31) | (u64)(e < 0 ? 0 : e > max ? max : e) << bits | m;
}

static void write(const char *s, long n) {
  register long x8 asm("x8") = 64, x0 asm("x0") = 1, x2 asm("x2") = n;
  register const char *x1 asm("x1") = s;
  asm volatile("svc 0" : "+r"(x0) : "r"(x1), "r"(x2), "r"(x8) : "memory");
}

void _start(void) {
  static const u64 modes[] = {1ul << 24, 0, 3ul << 24};
  for (int mode = 0; mode < 3; mode++)
    for (int op = 0; op < (int)(sizeof names / sizeof *names); op++) {
      u64 hash = op;
      seed = 12345 + op;
      asm volatile("msr fpcr, %0" : : "r"(modes[mode]));
      for (int i = 0; i < 3000; i++) {
        // products, quotients and sums of two of them are often next to the smallest normal number
        u64 k = rnd(), r[3];
        int e = (k & 127) + 30, d = (int)(k >> 16 & 7) - 4, k1 = k >> 8 & 7, k2 = k >> 12 & 7;
        union { u32 s[12]; u64 d[6]; } v;
        if (op < singles)
          for (int j = 0; j < 4; j++) {
            int tiny = !(rnd() & 3), other = names[op][1] == 'd' ? e + d : 127 - e + d;
            v.s[j] = number(23, tiny ? (int)(rnd() & 3) : e, 254, k1);
            v.s[4 + j] = number(23, tiny ? (int)(rnd() & 3) : other, 254, k2);
            v.s[8 + j] = number(23, rnd() & 3, 254, k2);
          }
        else
          for (int j = 0; j < 2; j++) {
            // the last ones are for a conversion to a single
            int tiny = !(rnd() & 3), first = i & 3 ? e * 7 : 1023 - 127 + d;
            v.d[j] = number(52, tiny ? (int)(rnd() & 3) : first, 2046, k1);
            v.d[2 + j] = number(52, tiny ? (int)(rnd() & 3) : names[op][1] == 'd' ? first + d : 1023 - first + d, 2046, k2);
            v.d[4 + j] = number(52, rnd() & 3, 2046, k2);
          }
        one(op, &v, r);
        for (int j = 0; j < 3; j++) {
          hash = (hash ^ r[j]) * 0x100000001b3ul;
          hash ^= hash >> 29;
        }
      }
      asm volatile("msr fpcr, xzr");
      char line[80];
      int n = 0;
      for (int i = 60; i >= 0; i -= 4) line[n++] = "0123456789abcdef"[hash >> i & 15];
      line[n++] = ' ';
      for (const char *s = names[op]; *s; s++) line[n++] = *s == '\n' ? ';' : *s;
      line[n++] = '\n';
      write(line, n);
    }
  asm volatile("mov x0, #0\n mov x8, #94\n svc 0");
}

