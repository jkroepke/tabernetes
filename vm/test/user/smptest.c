// SPDX-License-Identifier: MIT
// What a machine with several CPUs can get wrong: translations and code that another CPU still has,
// atomics, the order of memory, and address spaces that share the number of an old one. With one
// CPU everything here passes too.
//
//   smptest [ms per check, default 200] [check ...]        aarch64-linux-gnu-gcc -O2 -static -pthread
#define _GNU_SOURCE
#include <errno.h>
#include <linux/futex.h>
#include <linux/membarrier.h>
#include <pthread.h>
#include <sched.h>
#include <signal.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/syscall.h>
#include <sys/uio.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#define THREADS 4
#define PAGE 4096
#define PAGES 64

static int ms = 200;
static double end;
static atomic_int stop, bad;
static atomic_ulong version, seen;
static char why[200];

static double now(void)
{
  struct timespec t;

  clock_gettime(CLOCK_MONOTONIC, &t);
  return t.tv_sec * 1e3 + t.tv_nsec / 1e6;
}

static void wrong(const char *what, unsigned long got, unsigned long want)
{
  if (!atomic_fetch_add(&bad, 1))
    snprintf(why, sizeof(why), "%s: %lu, not %lu", what, got, want);
}

/* Threads that run @f until @work returns */
static void with_threads(void *(*f)(void *), int n, void (*work)(void))
{
  pthread_t t[2 * THREADS];

  stop = 0;
  for (long i = 0; i < n; i++)
    pthread_create(&t[i], NULL, f, (void *)i);
  end = now() + ms;
  work();
  stop = 1;
  for (int i = 0; i < n; i++)
    pthread_join(t[i], NULL);
}

static int fd;
static unsigned long *all, *page;  /* PAGES pages, and an address where one of them is */

static void shared_pages(int prot)
{
  fd = memfd_create("smptest", 0);
  if (ftruncate(fd, PAGES * PAGE))
    exit(99);
  all = mmap(NULL, PAGES * PAGE, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
  page = mmap(NULL, PAGE, prot, MAP_SHARED, fd, 0);
  version = 0;
}

/* Another page comes to the same address: who knows of it does not see the one before */
static void *read_page(void *arg)
{
  while (!stop) {
    unsigned long v = version, got = *(volatile unsigned long *)page;

    if (got < v)
      wrong("a page that was replaced", got, v);
  }
  return arg;
}
static void replace_page(void)
{
  for (unsigned long v = 1; now() < end; v++) {
    int i = v % PAGES;

    all[i * PAGE / 8] = v;
    if (mmap(page, PAGE, PROT_READ, MAP_SHARED | MAP_FIXED, fd, i * PAGE) != page)
      exit(98);
    version = v;
  }
}
static void check_remap(void)
{
  shared_pages(PROT_READ);
  with_threads(read_page, THREADS - 1, replace_page);
}

/* Nobody writes to a page that is read only, nor to the copy of a child */
static unsigned long *counter;
static void on_segv(int sig)
{
  sched_yield();
}
static void *count(void *arg)
{
  while (!stop)
    __atomic_fetch_add(&counter[(long)arg], 1, __ATOMIC_RELAXED);
  return arg;
}
static unsigned long sum(void)
{
  unsigned long s = 0;

  for (int i = 0; i < THREADS; i++)
    s += __atomic_load_n(&counter[i], __ATOMIC_RELAXED);
  return s;
}
static void wait_a_bit(void)
{
  for (double t = now() + 0.2; now() < t;)
    ;
}
static void protect_page(void)
{
  while (now() < end) {
    unsigned long a, b;
    int status;
    pid_t child;

    mprotect(counter, PAGE, PROT_READ);
    a = sum();
    wait_a_bit();
    b = sum();
    if (a != b)
      wrong("writes to a page that is read only", b - a, 0);
    mprotect(counter, PAGE, PROT_READ | PROT_WRITE);
    wait_a_bit();
    child = fork();
    if (!child) {
      a = sum();
      wait_a_bit();
      _exit(sum() != a);
    }
    waitpid(child, &status, 0);
    if (status)
      wrong("a child whose memory the parent changed", status, 0);
  }
}
static void check_protect(void)
{
  signal(SIGSEGV, on_segv);
  counter = mmap(NULL, PAGE, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  with_threads(count, THREADS - 1, protect_page);
  signal(SIGSEGV, SIG_DFL);
}

/* A function is written again, through another address, as a JIT does it */
static void *call(void *arg)
{
  unsigned (*f)(void) = (void *)page;

  while (!stop) {
    unsigned v = version, got;

    asm volatile("isb" ::: "memory");
    got = f();
    if (got < v)
      wrong("a function that was written again", got, v);
  }
  return arg;
}
static void write_function(void)
{
  unsigned *code = (unsigned *)all;

  for (unsigned v = 1; v < 65536 && now() < end; v++) {
    code[0] = 0x52800000 | v << 5;  /* mov w0, #v */
    __builtin___clear_cache((char *)page, (char *)page + 4);
    version = v;
  }
}
static void check_code(void)
{
  shared_pages(PROT_READ | PROT_EXEC);
  ((unsigned *)all)[0] = 0x52800000;
  ((unsigned *)all)[1] = 0xd65f03c0;  /* ret */
  __builtin___clear_cache((char *)page, (char *)page + 8);
  with_threads(call, THREADS - 1, write_function);
}

/* A page with two functions, compiled by the CPU of the first thread. The CPU of the second one runs only
 * one of them, and takes the module from the first CPU, while the other function is written again. */
static atomic_uint warm, take, written, warmed, took;
static unsigned result;
static void on_cpu(int cpu)
{
  cpu_set_t s;

  CPU_ZERO(&s);
  CPU_SET(cpu, &s);
  sched_setaffinity(0, sizeof(s), &s);  /* fails with one CPU */
}
static int is_round(atomic_uint *a, unsigned round)
{
  while (*a != round) {
    if (stop)
      return 0;
    sched_yield();
  }
  asm volatile("isb" ::: "memory");
  return 1;
}
static void *take_module(void *arg)
{
  void (*loop)(unsigned long, unsigned long) = (void *)page;
  unsigned (*f)(void) = (void *)(page + 64);
  long me = (long)arg;

  on_cpu(me + 1);
  for (unsigned r = 1; is_round(me ? &take : &warm, r); r++) {
    if (!me) {
      for (int i = 0; i < 4000; i++) {
        f();
        loop(50, 0);
      }
      warmed = r;
      continue;
    }
    loop(6000, 0);
    while (written != r);
    asm volatile("isb" ::: "memory");
    result = f();
    took = r;
  }
  return arg;
}
static void write_other_function(void)
{
  unsigned *code = (unsigned *)all + 128, seed = 1;

  on_cpu(0);
  for (unsigned r = 1; r < 32768 && now() < end + 4 * ms; r++) {
    code[0] = 0x52800000 | (2 * r - 1) << 5;  /* mov w0, # */
    __builtin___clear_cache((char *)(page + 64), (char *)(page + 64) + 4);
    warm = r;
    while (warmed != r)
      sched_yield();
    seed = seed * 1103515245 + 12345;
    take = r;
    for (volatile int i = (seed >> 8) % 4000; i > 0; i--);
    code[0] = 0x52800000 | 2 * r << 5;
    __builtin___clear_cache((char *)(page + 64), (char *)(page + 64) + 4);
    written = r;
    while (took != r)
      sched_yield();
    if (result != 2 * r)
      wrong("a function that was written while a CPU took its module", result, 2 * r);
    version = r;
  }
}
static void check_modules(void)
{
  static const unsigned loop[] = { 0xf1000400, 0x91000421, 0x54ffffc1, 0xd65f03c0 };  /* 1: subs x0, x0, #1; add x1, x1, #1; b.ne 1b; ret */
  static const unsigned f[] = { 0x52800000, 0x3400005f, 0xd503201f, 0xd65f03c0 };     /* mov w0, #0; cbz wzr, 1f; nop; 1: ret */
  cpu_set_t before;

  sched_getaffinity(0, sizeof(before), &before);
  shared_pages(PROT_READ | PROT_EXEC);
  memcpy(all, loop, sizeof(loop));
  memcpy(all + 64, f, sizeof(f));
  __builtin___clear_cache((char *)page, (char *)page + PAGE);
  with_threads(take_module, 2, write_other_function);
  sched_setaffinity(0, sizeof(before), &before);
}

/* process_vm_writev() writes a function while the thread that calls it makes its page executable and runs the
 * old one. When the page is made writable and executable again after that, the thread runs the new one. */
#define COPIED 1024L  /* pages that one call pins before it copies the first */
static unsigned *target;  /* the function, in the last page */
static volatile unsigned long *first;
static void *run_while_written(void *arg)
{
  unsigned (*f)(void) = (void *)target;

  on_cpu(1);
  for (unsigned r = 1; is_round(&warm, r); r++) {
    warmed = r;
    while (*first != r)
      sched_yield();
    mprotect(target, PAGE, PROT_READ | PROT_EXEC);
    seen += f() != r;
    while (written != r)
      sched_yield();
    mprotect(target, PAGE, PROT_READ | PROT_WRITE);
    mprotect(target, PAGE, PROT_READ | PROT_EXEC);
    result = f();
    took = r;
  }
  return arg;
}
static void write_from_outside(void)
{
  size_t size = COPIED * PAGE;
  char *to = (char *)first, *from = mmap(NULL, size, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  struct iovec local = { from, size }, remote = { to, size };

  on_cpu(0);
  memset(from, 1, size);
  for (unsigned r = 1; r < 65536 && now() < end; r++) {
    unsigned *code = (unsigned *)(from + size - PAGE);

    code[0] = 0x52800000 | r << 5;  /* mov w0, #r */
    code[1] = 0xd65f03c0;           /* ret */
    *(unsigned long *)from = r;
    mprotect(target, PAGE, PROT_READ | PROT_WRITE);
    warm = r;
    while (warmed != r)
      sched_yield();
    if (process_vm_writev(getpid(), &local, 1, &remote, 1, 0) != size)
      wrong("process_vm_writev", errno, 0);
    *first = r;  /* also after an error, for the other thread */
    written = r;
    while (took != r)
      sched_yield();
    if (result != r)
      wrong("a function that process_vm_writev wrote", result, r);
  }
  munmap(from, size);
}
static void check_written(void)
{
  cpu_set_t before;

  sched_getaffinity(0, sizeof(before), &before);
  first = mmap(NULL, COPIED * PAGE, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  target = (unsigned *)((char *)first + (COPIED - 1) * PAGE);
  target[0] = 0x52800000;
  target[1] = 0xd65f03c0;
  __builtin___clear_cache((char *)target, (char *)target + 8);
  warm = warmed = written = took = 0;
  with_threads(run_while_written, 1, write_from_outside);
  munmap((void *)first, COPIED * PAGE);
  sched_setaffinity(0, sizeof(before), &before);
}

/* Counters that all threads change: with the atomics of Armv8.1, in pairs, with LDXR and STXR, under a lock */
static struct {
  unsigned long add __attribute__((aligned(64)));
  unsigned long cas __attribute__((aligned(64)));
  unsigned long excl __attribute__((aligned(64)));
  unsigned long pair[2] __attribute__((aligned(64)));
  unsigned long pair2[2] __attribute__((aligned(64)));
  unsigned long mixed[2] __attribute__((aligned(64)));  /* a pair, and one half of it alone */
  unsigned long mixed2[2] __attribute__((aligned(64)));
  unsigned mixed32[2] __attribute__((aligned(64)));
  unsigned long locked __attribute__((aligned(64)));
  unsigned lock;
  unsigned short half[4] __attribute__((aligned(64)));
  unsigned char byte[8] __attribute__((aligned(64)));
} n;
static atomic_ulong rounds;

static void *change(void *arg)
{
  unsigned long k = 0;

  while (!stop) {
    unsigned long old, new, t, u;
    unsigned one = 1, fail;

    asm volatile(".arch armv8.1-a\n ldadd %1, xzr, %0" : "+Q"(n.add) : "r"(1UL));
    asm volatile(".arch armv8.1-a\n ldaddh %w1, wzr, %0" : "+Q"(n.half[1]) : "r"(1));
    asm volatile(".arch armv8.1-a\n ldaddb %w1, wzr, %0" : "+Q"(n.byte[3]) : "r"(1));
    old = __atomic_load_n(&n.cas, __ATOMIC_RELAXED);
    do {
      t = old;
      asm volatile(".arch armv8.1-a\n cas %0, %2, %1" : "+r"(old), "+Q"(n.cas) : "r"(t + 1));
    } while (old != t);
    do {
      asm volatile("ldxr %0, %2\n add %0, %0, #1\n stxr %w1, %0, %2" : "=&r"(new), "=&r"(fail), "+Q"(n.excl));
    } while (fail);
    do {
      asm volatile("ldaxp %0, %1, %3\n add %0, %0, #1\n sub %1, %1, #1\n stlxp %w2, %0, %1, %3"
        : "=&r"(t), "=&r"(u), "=&r"(fail), "+Q"(n.pair));
    } while (fail);
    if (t + u)
      wrong("a pair that is not one", t, -u);
    do {
      register unsigned long a asm("x0") = n.pair2[0], b asm("x1") = n.pair2[1];
      register unsigned long c asm("x2") = a + 1, d asm("x3") = b - 1;

      t = a;
      u = b;
      asm volatile(".arch armv8.1-a\n casp %0, %1, %2, %3, %4" : "+r"(a), "+r"(b) : "r"(c), "r"(d), "Q"(n.pair2) : "memory");
      fail = a != t || b != u;
    } while (fail);
    asm volatile(".arch armv8.1-a\n ldadd %1, xzr, %0" : "+Q"(n.mixed[k & 1]) : "r"(1UL));
    do {
      register unsigned long a asm("x0") = n.mixed[0], b asm("x1") = n.mixed[1];
      register unsigned long c asm("x2") = a + 1, d asm("x3") = b + 1;

      t = a;
      u = b;
      asm volatile(".arch armv8.1-a\n casp %0, %1, %2, %3, %4" : "+r"(a), "+r"(b) : "r"(c), "r"(d), "Q"(n.mixed) : "memory");
      fail = a != t || b != u;
    } while (fail);
    asm volatile(".arch armv8.1-a\n ldadd %1, xzr, %0" : "+Q"(n.mixed2[k & 1]) : "r"(1UL));
    do {
      asm volatile("ldxp %0, %1, %3\n add %0, %0, #1\n add %1, %1, #1\n stxp %w2, %0, %1, %3"
        : "=&r"(t), "=&r"(u), "=&r"(fail), "+Q"(n.mixed2));
    } while (fail);
    asm volatile(".arch armv8.1-a\n ldadd %w1, wzr, %0" : "+Q"(n.mixed32[k & 1]) : "r"(1));
    do {
      asm volatile("ldxp %w0, %w1, %3\n add %w0, %w0, #1\n add %w1, %w1, #1\n stxp %w2, %w0, %w1, %3"
        : "=&r"(t), "=&r"(u), "=&r"(fail), "+Q"(n.mixed32));
    } while (fail);
    do {
      asm volatile(".arch armv8.1-a\n swpa %w0, %w0, %1" : "+r"(one), "+Q"(n.lock));
      if (one)
        sched_yield();
    } while (one);
    n.locked++;
    asm volatile("stlr wzr, %0" : "=Q"(n.lock));
    k++;
  }
  rounds += k;
  return arg;
}
static void nothing(void)
{
  usleep(ms * 1000);
}
static void check_atomics(void)
{
  memset(&n, 0, sizeof(n));
  rounds = 0;
  with_threads(change, THREADS, nothing);
  seen = rounds;
  if (n.add != rounds) wrong("LDADD", n.add, rounds);
  if (n.half[1] != (unsigned short)rounds) wrong("LDADDH", n.half[1], (unsigned short)rounds);
  if (n.half[0] | n.half[2]) wrong("the neighbors of LDADDH", n.half[0] | n.half[2], 0);
  if (n.byte[3] != (unsigned char)rounds) wrong("LDADDB", n.byte[3], (unsigned char)rounds);
  if (n.byte[2] | n.byte[4]) wrong("the neighbors of LDADDB", n.byte[2] | n.byte[4], 0);
  if (n.cas != rounds) wrong("CAS", n.cas, rounds);
  if (n.excl != rounds) wrong("LDXR and STXR", n.excl, rounds);
  if (n.pair[0] != rounds) wrong("LDAXP and STLXP", n.pair[0], rounds);
  if (n.pair2[0] != rounds || n.pair2[1] != -rounds) wrong("CASP", n.pair2[0], rounds);
  if (n.mixed[0] + n.mixed[1] != 3 * rounds) wrong("CASP and LDADD of one half", n.mixed[0] + n.mixed[1], 3 * rounds);
  if (n.mixed2[0] + n.mixed2[1] != 3 * rounds) wrong("STXP and LDADD of one half", n.mixed2[0] + n.mixed2[1], 3 * rounds);
  if (n.mixed32[0] + n.mixed32[1] != (unsigned)(3 * rounds))
    wrong("STXP of 32 bits and LDADD of one half", n.mixed32[0] + n.mixed32[1], (unsigned)(3 * rounds));
  if (n.locked != rounds) wrong("a counter under a lock", n.locked, rounds);
}

/* Some threads change one half of a pair, the others both at once: no count gets lost, and who sees the new first half sees the second one of its time */
static unsigned long both[3][2] __attribute__((aligned(64)));
static atomic_ulong halves, pairs;

static void *change_halves(void *arg)
{
  unsigned long k = 0;

  while (!stop) {
    unsigned long t;
    unsigned fail;

    asm volatile(".arch armv8.1-a\n ldadd %1, xzr, %0" : "+Q"(both[0][k & 1]) : "r"(1UL));
    do {
      asm volatile("ldxr %0, %2\n add %0, %0, #1\n stxr %w1, %0, %2" : "=&r"(t), "=&r"(fail), "+Q"(both[1][k & 1]));
    } while (fail);
    k++;
  }
  halves += k;
  return arg;
}
static void *change_pairs(void *arg)
{
  unsigned long k = 0;

  while (!stop) {
    for (int i = 0; i < 3; i++) {
      unsigned long t, u;
      unsigned fail;

      if (k & 1 || i == 2)
        do {
          register unsigned long a asm("x0") = both[i][0], b asm("x1") = both[i][1];
          register unsigned long c asm("x2") = a + 1, d asm("x3") = b + 1;

          t = a;
          u = b;
          asm volatile(".arch armv8.1-a\n casp %0, %1, %2, %3, %4" : "+r"(a), "+r"(b) : "r"(c), "r"(d), "Q"(both[i]) : "memory");
          fail = a != t || b != u;
        } while (fail);
      else
        do {
          asm volatile("ldxp %0, %1, %3\n add %0, %0, #1\n add %1, %1, #1\n stxp %w2, %0, %1, %3"
            : "=&r"(t), "=&r"(u), "=&r"(fail), "+Q"(both[i]));
        } while (fail);
    }
    k++;
  }
  pairs += k;
  return arg;
}
static void *change_one(void *arg)
{
  return (long)arg % 2 ? change_pairs(arg) : change_halves(arg);
}
static void read_pair(void)
{
  while (now() < end) {
    unsigned long a = __atomic_load_n(&both[2][0], __ATOMIC_ACQUIRE), b = __atomic_load_n(&both[2][1], __ATOMIC_RELAXED);

    if (b < a)
      wrong("the second half of a pair behind its first one", b, a);
  }
}
static void check_pairs(void)
{
  memset(both, 0, sizeof(both));
  halves = pairs = 0;
  with_threads(change_one, THREADS, read_pair);
  seen = halves + pairs;
  if (both[0][0] + both[0][1] != halves + 2 * pairs) wrong("LDADD beside pairs", both[0][0] + both[0][1], halves + 2 * pairs);
  if (both[1][0] + both[1][1] != halves + 2 * pairs) wrong("STXR beside pairs", both[1][0] + both[1][1], halves + 2 * pairs);
  if (both[2][0] != pairs || both[2][1] != pairs) wrong("pairs alone", both[2][0], pairs);
}

/* Messages: who sees the flag sees the data, and of two threads that write and read crosswise one sees the other */
static struct { volatile unsigned long v __attribute__((aligned(64))); } data, flag, data2, flag2, data3, flag3, x[2], r[2], turn[2];

static void *receive(void *arg)
{
  while (!stop) {
    unsigned long f = flag.v, d, d2;

    asm volatile("dmb ishld" ::: "memory");
    d = data.v;
    if (d < f)
      wrong("a message behind DMB", d, f);
    asm volatile("ldar %0, %1" : "=r"(f) : "Q"(flag2.v) : "memory");
    d2 = data2.v;
    if (d2 < f)
      wrong("a message behind STLR", d2, f);
    if (f & 1)
      asm volatile(".arch armv8.3-a\n ldapr %0, %1" : "=r"(f) : "Q"(flag3.v) : "memory");
    else
      asm volatile(".arch armv8.4-a\n ldapur %0, [%1, #-8]" : "=r"(f) : "r"(&flag3.v + 1) : "memory");
    d2 = data3.v;
    if (d2 < f)
      wrong("a message behind STLUR", d2, f);
  }
  return arg;
}
static void send(void)
{
  for (unsigned long v = 1; v & 1023 || now() < end; v++) {
    data.v = v;
    asm volatile("dmb ishst" ::: "memory");
    flag.v = v;
    data2.v = v;
    asm volatile("stlr %1, %0" : "=Q"(flag2.v) : "r"(v) : "memory");
    data3.v = v;
    asm volatile(".arch armv8.4-a\n stlur %1, [%0, #8]" : : "r"(&flag3.v - 1), "r"(v) : "memory");
  }
}
/* both are in the round: they start it at the same time */
static void meet(long me, unsigned long round)
{
  int spins = 0;

  __atomic_store_n(&turn[me].v, round, __ATOMIC_SEQ_CST);
  while (__atomic_load_n(&turn[!me].v, __ATOMIC_SEQ_CST) < round && !stop)
    if (++spins > 200)
      sched_yield();
}
static const char *const crosswise[] = {
  "both threads missed the write of the other, with DMB", "the same with STLR and LDAR", "the same with SWPAL",
  "the same with membarrier()", "the same with STLUR and LDAR",
};
static void *cross(void *arg)
{
  long me = (long)arg;
  unsigned long t;

  for (unsigned long i = 1; !stop; i++) {
    meet(me, 2 * i);
    switch (i % 5) {
    case 0:
      x[me].v = i;
      asm volatile("dmb ish" ::: "memory");
      r[me].v = x[!me].v;
      break;
    case 1:
      asm volatile("stlr %2, %0\n ldar %1, %3" : "=Q"(x[me].v), "=&r"(t) : "r"(i), "Q"(x[!me].v) : "memory");
      r[me].v = t;
      break;
    case 2:
      asm volatile(".arch armv8.1-a\n swpal %2, %1, %0\n ldr %1, %3" : "+Q"(x[me].v), "=&r"(t) : "r"(i), "Q"(x[!me].v) : "memory");
      r[me].v = t;
      break;
    case 3:
      /* one of them orders both */
      x[me].v = i;
      if (me)
        syscall(SYS_membarrier, MEMBARRIER_CMD_PRIVATE_EXPEDITED, 0, 0);
      else
        asm volatile("" ::: "memory");
      r[me].v = x[!me].v;
      break;
    case 4:
      asm volatile(".arch armv8.4-a\n stlur %2, [%1]\n ldar %0, %3" : "=&r"(t) : "r"(&x[me].v), "r"(i), "Q"(x[!me].v) : "memory");
      r[me].v = t;
    }
    meet(me, 2 * i + 1);
    if (!me && !stop && r[0].v != i && r[1].v != i)
      wrong(crosswise[i % 5], r[0].v, i);
    if (!me)
      seen = i;
  }
  return arg;
}
static void check_order(void)
{
  static struct { long pad; signed char b[8]; short h[4]; int w[2]; } s = { 0, { 1, -2 }, { 3, -4 }, { 5, -6 } };
  unsigned long a, b, c, d;

  asm volatile(".arch armv8.4-a\n ldapursb %0, [%4, #1]\n ldapursh %w1, [%4, #10]\n ldapursw %2, [%4, #20]\n ldapurb %w3, [%4, #1]"
    : "=&r"(a), "=&r"(b), "=&r"(c), "=&r"(d) : "r"(s.b) : "memory");
  if (a != -2UL || b != (unsigned)-4 || c != -6UL || d != 0xfe)
    wrong("LDAPUR with a sign", a, -2UL);
  asm volatile(".arch armv8.4-a\n stlurh %w1, [%0, #13]" : : "r"(s.b), "r"(0x1234) : "memory");
  if (*((unsigned char *)s.b + 13) != 0x34 || *((unsigned char *)s.b + 14) != 0x12)
    wrong("STLUR that is not aligned", *((unsigned char *)s.b + 13), 0x34);
  data.v = flag.v = data2.v = flag2.v = data3.v = flag3.v = 0;
  with_threads(receive, THREADS - 1, send);
  memset(turn, 0, sizeof(turn));
  memset(x, 0, sizeof(x));
  syscall(SYS_membarrier, MEMBARRIER_CMD_REGISTER_PRIVATE_EXPEDITED, 0, 0);
  with_threads(cross, 2, nothing);
}

/* Time does not go back from one CPU to another one. In a browser the clock has steps of 5 us and every
 * CPU has the same one. In Node.js a CPU knows the clock of CPU 0 only as well as that answers, which
 * takes up to 2 us on a busy computer. */
static const unsigned long CLOCK_ERROR = 2500;
static unsigned long ns(void)
{
  struct timespec t;

  clock_gettime(CLOCK_MONOTONIC, &t);
  return t.tv_sec * 1000000000UL + t.tv_nsec;
}
static void *read_clock(void *arg)
{
  while (!stop) {
    unsigned long before = __atomic_load_n(&data.v, __ATOMIC_SEQ_CST), t = ns();

    if (t + CLOCK_ERROR < before)
      wrong("the clock of another CPU", t, before);
    __atomic_store_n(&data.v, t, __ATOMIC_SEQ_CST);
    seen++;
  }
  return arg;
}
static void check_clock(void)
{
  data.v = 0;
  with_threads(read_clock, THREADS, nothing);
}

/* A signal reaches a thread that only computes */
static atomic_ulong signals;
static void on_usr1(int sig)
{
  signals++;
}
static void *compute(void *arg)
{
  volatile unsigned long k = 0;

  version = 1;
  while (!stop)
    k++;
  return arg;
}
static void check_signals(void)
{
  pthread_t t;

  signal(SIGUSR1, on_usr1);
  signals = 0;
  stop = 0;
  pthread_create(&t, NULL, compute, NULL);
  while (!version)
    sched_yield();
  end = now() + ms;
  for (unsigned long k = 1; now() < end; k++) {
    double sent = now();

    pthread_kill(t, SIGUSR1);
    while (signals < k && now() < sent + 1000)
      sched_yield();
    if (signals != k) {
      wrong("signals", signals, k);
      break;
    }
    version = k;
  }
  stop = 1;
  pthread_join(t, NULL);
}

/* A page is given back while another thread gives back a large area around it: it is empty at once */
#define AREA (4ul << 30)
#define TABLE (2ul << 20)
static char *area;
static void *give_back(void *arg)
{
  while (!stop) {
    for (size_t i = 0; i < AREA; i += TABLE)
      area[i] = 1;
    madvise(area, AREA, MADV_DONTNEED);
  }
  return arg;
}
static void give_back_one(void)
{
  /* not in the entries of the TLB that the other thread uses */
  volatile unsigned long *p = (void *)(area + AREA / 2 + 37 * PAGE);

  for (unsigned long k = 1; now() < end; k++) {
    *p = k;
    for (int i = 0; i < 100; i++)
      (void)*p;
    madvise((void *)p, PAGE, MADV_DONTNEED);
    if (*p)
      wrong("a page that was given back", *p, 0);
    version = k;
  }
}
static void check_overlap(void)
{
  area = mmap(NULL, AREA, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS | MAP_NORESERVE, -1, 0);
  if (area == MAP_FAILED) {
    wrong("mmap", 0, 1);
    return;
  }
  with_threads(give_back, 1, give_back_one);
  munmap(area, AREA);
}

/* Processes with their own data at the same addresses, while others come and go */
static unsigned long own[16][PAGE / 8];

static int look(unsigned long me, int n)
{
  for (int k = 0; k < n; k++)
    for (int i = 0; i < 16; i++)
      if (__atomic_load_n(&own[i][k % (PAGE / 8)], __ATOMIC_RELAXED) != me + i)
        return 1;
  return 0;
}
static void fill(unsigned long me)
{
  for (int i = 0; i < 16; i++)
    for (int k = 0; k < PAGE / 8; k++)
      own[i][k] = me + i;
}
static int stay(unsigned long me)
{
  fill(me);
  while (now() < end) {
    if (look(me, 20000))
      return 1;
    if (me % 3000 == 0)
      sched_yield();
    else if (me % 3000 == 1000)
      usleep(100);
  }
  return 0;
}
static int come_and_go(unsigned long me)
{
  fill(me);
  for (unsigned long k = 1; now() < end; k++) {
    int status;
    pid_t child = fork();

    if (!child) {
      if (look(me, 100))
        _exit(2);
      fill(me + k * 100000);
      _exit(look(me + k * 100000, 1000) ? 3 : 0);
    }
    waitpid(child, &status, 0);
    if (status)
      return WIFEXITED(status) ? WEXITSTATUS(status) : 4;
    if (look(me, 100))
      return 5;
  }
  return 0;
}
static void check_spaces(void)
{
  int status;

  end = now() + 2 * ms;
  for (int i = 1; i <= 2 * THREADS; i++)
    if (!fork())
      _exit(i & 1 ? stay(i * 1000) : come_and_go(i * 1000));
  while (wait(&status) > 0)
    if (status)
      wrong("a process that saw the memory of another one", status, 0);
}

/* The CPUs of a thread change while it waits in a system call, which has to end as if nothing had happened */
static atomic_int tids[2 * THREADS];
static void *wait_often(void *arg)
{
  long me = (long)arg;
  int word = 0;
  unsigned x = me;

  tids[me] = syscall(SYS_gettid);
  while (!stop) {
    struct timespec t = { 0, 20000 };

    /* it may only move while it runs code of its own */
    x = x * 1103515245 + 12345;
    for (volatile int i = x >> 16 & 1023; i; i--);
    long r = me & 1 ? syscall(SYS_sched_yield) : syscall(SYS_futex, &word, FUTEX_WAIT_PRIVATE, 0, &t, NULL, 0);

    if (r && (r != -1 || (errno != ETIMEDOUT && errno != EAGAIN && errno != EINTR)))
      wrong("what a system call returns", r, 0);
    seen++;
  }
  tids[me] = 0;
  return arg;
}
static void change_cpus(void)
{
  int cpus = sysconf(_SC_NPROCESSORS_ONLN);

  for (unsigned x = 1; now() < end;) {
    x = x * 1103515245 + 12345;
    int tid = tids[(x >> 16) % (2 * THREADS)];
    cpu_set_t s;

    CPU_ZERO(&s);
    CPU_SET((x >> 8) % cpus, &s);
    if (tid) sched_setaffinity(tid, sizeof(s), &s);
  }
}
static void check_moves(void)
{
  int before = ms;

  ms *= 5;  /* rare */
  with_threads(wait_often, 2 * THREADS, change_cpus);
  ms = before;
}

/* A machine with little to do moves its tasks to one CPU when they are back from a system call (quiet.c in the
 * kernel). A signal may have ended that call and be gone by then: the call has to start again. */
static void check_ended(void)
{
  int to[2], from[2], failed = 0;
  cpu_set_t before, both;
  signed char c = 0;
  pid_t child;

  if (sysconf(_SC_NPROCESSORS_ONLN) < 2)
    return;
  sched_getaffinity(0, sizeof(before), &before);
  CPU_ZERO(&both);
  CPU_SET(0, &both);
  CPU_SET(1, &both);
  if (pipe(to) || pipe(from))
    exit(97);
  child = fork();
  while (!child) {
    on_cpu(1);
    if (write(from[1], "", 1) != 1)
      _exit(1);
    c = read(to[0], &c, 1) == 1 ? sched_getcpu() : -1;
    if (write(from[1], &c, 1) != 1)
      _exit(1);
  }
  on_cpu(0);
  /* it takes some seconds until the machine has forgotten the work of the checks before */
  for (end = now() + 5000; seen < 100 && now() < end && !failed;) {
    failed |= read(from[0], &c, 1) != 1;
    usleep(seen ? 300 : 10000);
    sched_setaffinity(child, sizeof(both), &both);
    kill(child, SIGSTOP);
    kill(child, SIGCONT);
    usleep(300);
    failed |= write(to[1], "", 1) != 1 || read(from[0], &c, 1) != 1 || c < 0;
    seen += !c;
  }
  if (failed)
    wrong("a call that a signal had ended, after moves", seen, 100);
  kill(child, SIGKILL);
  waitpid(child, NULL, 0);
  close(to[0]), close(to[1]), close(from[0]), close(from[1]);
  sched_setaffinity(0, sizeof(before), &before);
}

/* Two threads that get work after a quiet time have a CPU each, although they make system calls */
static double used[2];
static void *work_and_call(void *arg)
{
  struct timespec t;

  while (!stop)
    syscall(SYS_getppid);
  clock_gettime(CLOCK_THREAD_CPUTIME_ID, &t);
  used[(long)arg] = t.tv_sec * 1e3 + t.tv_nsec / 1e6;
  return arg;
}
static void check_apart(void)
{
  int before = ms, percent;
  double began;

  if (sysconf(_SC_NPROCESSORS_ONLN) < 2)
    return;
  usleep(1500000);
  /* they share one for the first 20 ms */
  ms = 400;
  began = now();
  with_threads(work_and_call, 2, nothing);
  percent = (used[0] + used[1]) / (now() - began) * 100;
  if (percent < 150)
    wrong("percent of a CPU for two threads", percent, 200);
  seen = percent;
  ms = before;
}

/* A CPU runs a long function for the first time while another one writes an instruction of it. What it ran then
 * may be old or new, but from the next time on it is the new one. */
#define LONG 900
static void *run_first(void *arg)
{
  unsigned (*f)(void) = (void *)page;

  on_cpu(1);
  for (unsigned r = 1; is_round(&warm, r); r++) {
    warmed = r;
    seen += f() == 2 * r;
    while (written != r);
    asm volatile("isb" ::: "memory");
    result = f();
    took = r;
  }
  return arg;
}
static void write_while_new(void)
{
  unsigned *code = (unsigned *)all, seed = 1;

  on_cpu(0);
  for (unsigned r = 1; r < 32768 && now() < end; r++) {
    unsigned at = r * 37 % (LONG - 1);

    code[at] = 0x52800000 | (2 * r - 1) << 5;  /* mov w0, # */
    __builtin___clear_cache((char *)page, (char *)page + PAGE);
    seed = seed * 1103515245 + 12345;
    warm = r;
    while (warmed != r);
    for (volatile int i = (seed >> 8) % 1000; i > 0; i--);
    code[at] = 0x52800000 | 2 * r << 5;
    __builtin___clear_cache((char *)page + 4 * at, (char *)page + 4 * at + 4);
    written = r;
    while (took != r)
      sched_yield();
    if (result != 2 * r)
      wrong("a function that was written while it ran for the first time", result, 2 * r);
    code[at] = 0xd503201f;
    version = r;
  }
}
static void check_first(void)
{
  cpu_set_t before;

  if (sysconf(_SC_NPROCESSORS_ONLN) < 2)
    return;
  sched_getaffinity(0, sizeof(before), &before);
  shared_pages(PROT_READ | PROT_EXEC);
  for (int i = 0; i < LONG; i++)
    ((unsigned *)all)[i] = 0xd503201f;  /* nop */
  ((unsigned *)all)[LONG - 1] = 0xd65f03c0;  /* ret */
  __builtin___clear_cache((char *)page, (char *)page + PAGE);
  warm = warmed = written = took = 0;
  with_threads(run_first, 1, write_while_new);
  sched_setaffinity(0, sizeof(before), &before);
}

static const struct { const char *name; void (*f)(void); } checks[] = {
  { "remap", check_remap }, { "overlap", check_overlap }, { "protect", check_protect }, { "code", check_code }, { "modules", check_modules }, { "first", check_first },
  { "written", check_written }, { "atomics", check_atomics }, { "pairs", check_pairs }, { "order", check_order }, { "clock", check_clock },
  { "signals", check_signals }, { "spaces", check_spaces }, { "moves", check_moves },
  { "ended", check_ended }, { "apart", check_apart },
};

int main(int argc, char **argv)
{
  int failed = 0;

  if (argc > 1)
    ms = atoi(argv[1]);
  setbuf(stdout, NULL);
  for (int i = 0; i < sizeof(checks) / sizeof(checks[0]); i++) {
    int wanted = argc < 3;

    for (int k = 2; k < argc; k++)
      wanted |= !strcmp(argv[k], checks[i].name);
    if (!wanted)
      continue;
    bad = 0;
    version = seen = 0;
    /* a task that the kernel has lost must not stop the tests for ever */
    alarm(60);
    checks[i].f();
    if (bad)
      printf("FAIL %s: %s (%d times)\n", checks[i].name, why, (int)bad);
    else
      printf("ok %s (%lu)\n", checks[i].name, version ? version : seen);
    failed += bad != 0;
  }
  printf("%d failed\n", failed);
  return failed;
}
