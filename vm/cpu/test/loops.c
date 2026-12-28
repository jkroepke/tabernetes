// SPDX-License-Identifier: MIT
// loops <number> <rounds> [flush]: inner loops as programs have them, over arrays with fresh values, for
// ops.mjs --loops, which reads the names from the lines with LOOP. flush: with flush to zero.
// `mise run bench` runs them too, by number, and compares releases: add loops at the end and change none.
#include <arm_neon.h>

typedef unsigned long u64;
#define N 1024
#define LOOP(name, body) __attribute__((noinline)) static void body

static float fx[4 * N], fy[4 * N], fz[4 * N];
static double dx[N], dy[N], dz[N], dvx[N], dvy[N], dvz[N], dm[N];
static int32_t ix[N], im[N], ie[N], ip[N];
static int8_t bx[4 * N], by[4 * N];
static int16_t hx[N], hy[N], hz[N];
static volatile float fsum;
static volatile double dsum;
static volatile int isum;

static long sys(long nr, long a)
{
    register long x8 asm("x8") = nr, x0 asm("x0") = a;
    asm volatile("svc 0" : "+r"(x0) : "r"(x8) : "memory");
    return x0;
}
void *memset(void *p, int c, u64 n)
{
    for (char *q = p; n--;) *q++ = c;
    return p;
}

LOOP("distance of two image patches", patches(void))
{
    float sum = 0;
    for (int at = 0; at < 32; at++) {
        const float *a = fx + 7 * at, *b = fy + 11 * at;
        float d = 0;
        for (int y = 0; y < 7; y++, a += 96, b += 96) {
            float32x4_t v[5];
            for (int i = 0; i < 5; i++) {
                float32x4_t e = vsubq_f32(vld1q_f32(a + 4 * i), vld1q_f32(b + 4 * i));
                v[i] = vmulq_f32(e, e);
            }
            float e = a[20] - b[20];
            float32x4_t s = vaddq_f32(vaddq_f32(v[0], v[2]), vaddq_f32(v[1], v[3]));
            d += vaddvq_f32(v[4]) + vaddvq_f32(s) + e * e;
        }
        sum += d;
    }
    fsum = sum;
}
LOOP("weighted sum of four rows", rows(void))
{
    float32x4_t w = {0.1f, 0.4f, 0.3f, 0.2f};
    for (int i = 0; i < N; i += 16)
        for (int k = 0; k < 16; k += 4) {
            float32x4_t a = vfmaq_laneq_f32(vmulq_laneq_f32(vld1q_f32(fx + i + k), w, 0), vld1q_f32(fx + N + i + k), w, 1);
            float32x4_t b = vfmaq_laneq_f32(vmulq_laneq_f32(vld1q_f32(fx + 2 * N + i + k), w, 2), vld1q_f32(fx + 3 * N + i + k), w, 3);
            vst1q_f32(fz + i + k, vaddq_f32(a, b));
        }
}
LOOP("matrix product, 4 by 4 floats", product(void))
{
    for (int at = 0; at < N; at += 64) {
        float32x4_t c0 = vdupq_n_f32(0), c1 = c0, c2 = c0, c3 = c0;
        for (int k = 0; k < 64; k += 4) {
            float32x4_t a = vld1q_f32(fx + at + k), b = vld1q_f32(fy + at + k);
            c0 = vfmaq_laneq_f32(c0, a, b, 0);
            c1 = vfmaq_laneq_f32(c1, a, b, 1);
            c2 = vfmaq_laneq_f32(c2, a, b, 2);
            c3 = vfmaq_laneq_f32(c3, a, b, 3);
        }
        vst1q_f32(fz + at, c0);
        vst1q_f32(fz + at + 4, c1);
        vst1q_f32(fz + at + 8, c2);
        vst1q_f32(fz + at + 12, c3);
    }
}
LOOP("sum of products, floats", dot(void))
{
    float s = 0;
    for (int i = 0; i < N; i++) s += fx[i] * fy[i];
    fsum = s;
}
LOOP("rays against spheres, floats", rays(void))
{
    float best = 1e30f;
    for (int i = 0; i < N / 4; i++) {
        const float *s = fx + 4 * i, *d = fy + 4 * (i & 63);
        float ox = 0.5f - s[0], oy = 0.25f - s[1], oz = -5 - s[2];
        float b = ox * d[0] + oy * d[1] + oz * d[2];
        float c = ox * ox + oy * oy + oz * oz - s[3] * s[3];
        float h = b * b - c;
        if (h <= 0) continue;
        float t = -b - __builtin_sqrtf(h);
        if (t > 0.001f && t < best) best = t;
    }
    fsum = best;
}
LOOP("bodies that attract each other, doubles", bodies(void))
{
    for (int i = 0; i < 16; i++)
        for (int j = i + 1; j < 16; j++) {
            double x = dx[i] - dx[j], y = dy[i] - dy[j], z = dz[i] - dz[j];
            double d2 = x * x + y * y + z * z + 0.01, mag = 0.001 / (d2 * __builtin_sqrt(d2));
            dvx[i] -= x * dm[j] * mag;
            dvy[i] -= y * dm[j] * mag;
            dvz[i] -= z * dm[j] * mag;
            dvx[j] += x * dm[i] * mag;
            dvy[j] += y * dm[i] * mag;
            dvz[j] += z * dm[i] * mag;
        }
}
LOOP("a polynomial of each double", polynomial(void))
{
    double s = 0;
    for (int i = 0; i < N; i++) {
        double x = dx[i];
        s += ((((x * 0.008 + 0.04) * x + 0.16) * x + 0.5) * x + 1) * x;
    }
    dsum = s;
}
LOOP("the largest of doubles, with a branch", largest(void))
{
    double m = -1e300;
    int at = 0;
    for (int i = 0; i < N; i++)
        if (dx[i] > m) m = dx[i], at = i;
    dsum = m + at;
}
LOOP("requantize, one shift", requantize(void))
{
    int32x4_t m = vdupq_n_s32(1518500250), e = vdupq_n_s32(-9), zero = vdupq_n_s32(3);
    for (int i = 0; i < N; i += 8) {
        int32x4_t a = vaddq_s32(vrshlq_s32(vqrdmulhq_s32(vld1q_s32(ix + i), m), e), zero);
        int32x4_t b = vaddq_s32(vrshlq_s32(vqrdmulhq_s32(vld1q_s32(ix + i + 4), m), e), zero);
        vst1_s8(bx + i, vqmovn_s16(vcombine_s16(vqmovn_s32(a), vqmovn_s32(b))));
    }
}
LOOP("requantize, a shift per channel", channels(void))
{
    int32x4_t zero = vdupq_n_s32(3);
    for (int i = 0; i < N; i += 4) {
        int32x4_t a = vqrdmulhq_s32(vld1q_s32(ix + i), vld1q_s32(im + i));
        a = vaddq_s32(vrshlq_s32(a, vnegq_s32(vld1q_s32(ie + i))), zero);
        vst1_lane_s32((int32_t *)(bx + i), vreinterpret_s32_s8(vqmovn_s16(vcombine_s16(vqmovn_s32(a), vdup_n_s16(0)))), 0);
    }
}
LOOP("shifts left by a count per lane", left(void))
{
    for (int i = 0; i < N; i += 4) vst1q_s32(ip + i, vshlq_s32(vld1q_s32(ix + i), vld1q_s32(ie + i)));
}
LOOP("sums of products of bytes", bytes(void))
{
    int32x4_t s = vdupq_n_s32(0);
    for (int i = 0; i < N; i += 16) {
        int8x16_t a = vld1q_s8(bx + i), b = vld1q_s8(by + i);
        int16x8_t p = vmlal_s8(vmull_s8(vget_low_s8(a), vget_low_s8(b)), vget_high_s8(a), vget_high_s8(b));
        s = vpadalq_s16(s, p);
    }
    isum = vaddvq_s32(s);
}
LOOP("fixed point of 16 bits", fixed(void))
{
    int16x8_t c = vdupq_n_s16(23170);
    for (int i = 0; i < N; i += 8) {
        int16x8_t a = vqrdmulhq_s16(vld1q_s16(hx + i), c), b = vqdmulhq_s16(vld1q_s16(hy + i), c);
        vst1q_s16(hz + i, vqaddq_s16(a, b));
    }
}

static void (*const loops[])(void) = {patches, rows, product, dot, rays, bodies, polynomial, largest, requantize, channels, left, bytes, fixed};

static u64 number(const char *s)
{
    u64 v = 0;
    while (*s) v = v * 10 + (*s++ - '0');
    return v;
}
__attribute__((used)) static void run(long *sp)
{
    char **argv = (char **)(sp + 1);
    unsigned r = 12345;
    for (int i = 0; i < 4 * N; i++) {
        r = r * 1103515245 + 12345;
        fx[i] = (int)(r >> 16) % 1000 * 0.004f - 2;
        fy[i] = (int)(r >> 8) % 1000 * 0.001f - 0.5f;
        bx[i] = r >> 20;
        by[i] = r >> 12;
    }
    for (int i = 0; i < N; i++) {
        r = r * 1103515245 + 12345;
        dx[i] = fx[i], dy[i] = fy[i], dz[i] = fx[N + i], dm[i] = 1 + fy[N + i];
        ix[i] = (int)r >> 12;
        im[i] = 1073741824 + (r >> 4);
        ie[i] = 7 + (r >> 9) % 5;
        hx[i] = r >> 3;
        hy[i] = r >> 14;
    }
    if (sp[0] > 3) asm volatile("msr fpcr, %0" : : "r"(1L << 24));
    void (*loop)(void) = loops[number(argv[1])];
    for (u64 n = number(argv[2]); n--;) loop();
    sys(93, 0);
}
asm(".globl _start\n_start: mov x0, sp\n b run\n");
