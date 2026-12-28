// What a kernel must get right for arm64 programs, each check one line of output:
// "ok <name>" or "FAIL <name> ...". Build static or dynamic, with -pthread:
//   aarch64-linux-gnu-gcc -O2 -pthread -o ktest ktest.c
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <sched.h>
#include <setjmp.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/auxv.h>
#include <sys/mman.h>
#include <sys/ptrace.h>
#include <sys/socket.h>
#include <sys/syscall.h>
#include <sys/time.h>
#include <sys/uio.h>
#include <sys/wait.h>
#include <time.h>
#include <ucontext.h>
#include <unistd.h>
#include <elf.h>
#include <linux/bpf.h>
#include <linux/futex.h>
#include <linux/if_ether.h>
#include <linux/if_packet.h>

static int failed;
#define CHECK(name, cond, fmt, ...) do { \
  if (cond) printf("ok %s\n", name); \
  else { failed++; printf("FAIL %s: " fmt "\n", name, ##__VA_ARGS__); } \
  fflush(stdout); } while (0)

#define PG 4096UL

/* --- faults --- */
static sigjmp_buf jb;
static volatile siginfo_t last_info;
static volatile uint64_t last_far, last_esr, last_pc;

static void on_fault(int sig, siginfo_t *si, void *ctx)
{
  ucontext_t *uc = ctx;
  struct _aarch64_ctx *head = (void *)uc->uc_mcontext.__reserved;

  last_info = *si;
  last_far = uc->uc_mcontext.fault_address;
  last_pc = uc->uc_mcontext.pc;
  last_esr = 0;
  while (head->magic) {
    if (head->magic == ESR_MAGIC)
      last_esr = ((struct esr_context *)head)->esr;
    head = (void *)((char *)head + head->size);
  }
  siglongjmp(jb, 1);
}

static int faults(void (*fn)(volatile char *), volatile char *p)
{
  if (sigsetjmp(jb, 1))
    return 1;
  fn(p);
  return 0;
}
static void do_read(volatile char *p) { (void)*p; }
static void do_write(volatile char *p) { *p = 1; }
static void do_exec(volatile char *p) { ((void (*)(void))p)(); }

static void test_mm(void)
{
  struct sigaction sa = { .sa_sigaction = on_fault, .sa_flags = SA_SIGINFO | SA_NODEFER };
  char *p, *q;
  int pfd[2], st;
  pid_t pid;

  sigaction(SIGSEGV, &sa, NULL);
  sigaction(SIGBUS, &sa, NULL);

  p = mmap(NULL, 4 * PG, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  CHECK("mmap anon", p != MAP_FAILED && p[0] == 0 && p[4 * PG - 1] == 0, "%p", p);
  CHECK("mmap high", (uintptr_t)p > (1UL << 39), "%p is below 2^39", p);
  p[0] = 1; p[PG] = 2;
  mprotect(p, PG, PROT_READ);
  CHECK("mprotect ro read", !faults(do_read, p) && p[0] == 1, "");
  CHECK("mprotect ro write faults", faults(do_write, p), "");
  CHECK("fault si_addr", last_info.si_signo == SIGSEGV && last_info.si_addr == p && last_info.si_code == SEGV_ACCERR,
        "sig %d addr %p code %d", last_info.si_signo, last_info.si_addr, last_info.si_code);
  CHECK("fault_address", last_far == (uintptr_t)p, "%llx", (unsigned long long)last_far);
  CHECK("esr write", (last_esr >> 26) == 0x24 && (last_esr & 0x40), "%llx", (unsigned long long)last_esr);
  mprotect(p, PG, PROT_NONE);
  CHECK("prot none read faults", faults(do_read, p), "");
  mprotect(p, PG, PROT_READ | PROT_WRITE);
  CHECK("mprotect back", !faults(do_write, p) && p[0] == 1, "");
  CHECK("exec of data faults", faults(do_exec, p + 2 * PG), "");
  CHECK("exec fault pc", last_pc == (uintptr_t)p + 2 * PG && (last_esr >> 26) == 0x20, "pc %llx esr %llx",
        (unsigned long long)last_pc, (unsigned long long)last_esr);
  munmap(p + PG, PG);
  CHECK("munmap faults", faults(do_read, p + PG), "");
  CHECK("fault maperr", last_info.si_code == SEGV_MAPERR, "%d", last_info.si_code);
  CHECK("null faults", faults(do_read, (char *)8), "");
  CHECK("kernel address faults", faults(do_read, (char *)0xffff000000001000UL), "");
  CHECK("non canonical faults", faults(do_read, (char *)0x0001000000000000UL), "");
  madvise(p, PG, MADV_DONTNEED);
  CHECK("madvise dontneed", p[0] == 0, "%d", p[0]);

  /* copy on write */
  p[0] = 5; p[2 * PG] = 6;
  pipe(pfd);
  pid = fork();
  if (!pid) {
    char ok = p[0] == 5 && p[2 * PG] == 6;
    p[0] = 50; p[2 * PG] = 60;
    write(pfd[1], &ok, 1);
    _exit(p[0] == 50 ? 3 : 4);
  }
  p[2 * PG] = 7;
  { char ok = 0; read(pfd[0], &ok, 1); waitpid(pid, &st, 0);
    CHECK("cow", ok && WEXITSTATUS(st) == 3 && p[0] == 5 && p[2 * PG] == 7, "ok %d st %x p %d %d", ok, st, p[0], p[2 * PG]); }

  /* shared memory */
  q = mmap(NULL, PG, PROT_READ | PROT_WRITE, MAP_SHARED | MAP_ANONYMOUS, -1, 0);
  pid = fork();
  if (!pid) { q[0] = 42; _exit(0); }
  waitpid(pid, &st, 0);
  CHECK("shared anon", q[0] == 42, "%d", q[0]);

  /* a file mapping, private and shared */
  {
    int fd = open("/tmp/ktest.map", O_RDWR | O_CREAT | O_TRUNC, 0600);
    char buf[8] = "";
    char *s, *t;

    ftruncate(fd, 2 * PG);
    pwrite(fd, "abc", 3, PG);
    s = mmap(NULL, 2 * PG, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    t = mmap(NULL, 2 * PG, PROT_READ | PROT_WRITE, MAP_PRIVATE, fd, 0);
    CHECK("file map", s != MAP_FAILED && s[PG] == 'a' && t[PG + 2] == 'c', "");
    s[PG] = 'x';
    pread(fd, buf, 3, PG);
    CHECK("file map shared write", !memcmp(buf, "xbc", 3) && t[PG] == 'x', "%s", buf);
    t[PG + 1] = 'y';
    pread(fd, buf, 3, PG);
    CHECK("file map private write", !memcmp(buf, "xbc", 3) && t[PG + 1] == 'y' && s[PG + 1] == 'b', "%s", buf);
    ftruncate(fd, PG);
    CHECK("sigbus past eof", faults(do_read, s + PG) && last_info.si_signo == SIGBUS, "sig %d", last_info.si_signo);
    munmap(s, 2 * PG); munmap(t, 2 * PG); close(fd); unlink("/tmp/ktest.map");
  }

  /* code that changes: a function that returns a constant */
  {
    uint32_t *code = mmap(NULL, PG, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
    int (*fn)(void) = (int (*)(void))code;
    int a, b, c;

    code[0] = 0x52800540;	/* mov w0, #42 */
    code[1] = 0xd65f03c0;	/* ret */
    mprotect(code, PG, PROT_READ | PROT_EXEC);
    a = fn();
    mprotect(code, PG, PROT_READ | PROT_WRITE);
    code[0] = 0x52800560;	/* mov w0, #43 */
    mprotect(code, PG, PROT_READ | PROT_EXEC);
    __builtin___clear_cache((char *)code, (char *)code + 8);
    b = fn();
    mprotect(code, PG, PROT_READ | PROT_WRITE | PROT_EXEC);
    code[0] = 0x52800580;	/* mov w0, #44 */
    __builtin___clear_cache((char *)code, (char *)code + 8);
    c = fn();
    CHECK("code changes", a == 42 && b == 43 && c == 44, "%d %d %d", a, b, c);
    /* a new page at the same address after munmap */
    munmap(code, PG);
    code = mmap(code, PG, PROT_READ | PROT_WRITE | PROT_EXEC, MAP_PRIVATE | MAP_ANONYMOUS | MAP_FIXED, -1, 0);
    code[0] = 0x528005a0;	/* mov w0, #45 */
    code[1] = 0xd65f03c0;
    __builtin___clear_cache((char *)code, (char *)code + 8);
    CHECK("code in a new page", fn() == 45, "");
    munmap(code, PG);
  }
  /* A JIT with one mapping to write and one to run: IC IVAU while the second one has no page table entry */
  {
    int fd = memfd_create("code", 0), a, b, c;

    ftruncate(fd, PG);
    uint32_t *code = mmap(NULL, PG, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    char *x = mmap(NULL, PG, PROT_READ | PROT_EXEC, MAP_SHARED, fd, 0);
    code[0] = 0x52800540;	/* mov w0, #42 */
    code[1] = 0xd65f03c0;	/* ret */
    __builtin___clear_cache(x, x + 8);
    a = ((int (*)(void))x)();
    madvise(x, PG, MADV_DONTNEED);
    code[0] = 0x52800560;	/* mov w0, #43 */
    __builtin___clear_cache(x, x + 8);
    b = ((int (*)(void))x)();
    munmap(x, PG);
    x = mmap(NULL, PG, PROT_READ | PROT_EXEC, MAP_SHARED, fd, 0);
    code[0] = 0x52800580;	/* mov w0, #44 */
    __builtin___clear_cache(x, x + 8);
    c = ((int (*)(void))x)();
    CHECK("code through another mapping", a == 42 && b == 43 && c == 44, "%d %d %d", a, b, c);
    pid = fork();
    if (!pid) {
      code[0] = 0x528005a0;	/* mov w0, #45 */
      __builtin___clear_cache(x, x + 8);
      _exit(((int (*)(void))x)());
    }
    waitpid(pid, &st, 0);
    CHECK("code through another mapping, after fork", WEXITSTATUS(st) == 45, "%x", st);
    munmap(code, PG); munmap(x, PG); close(fd);
  }

  /* mremap and a big sparse mapping */
  {
    char *m = mmap(NULL, PG, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
    char *big;

    m[5] = 9;
    m = mremap(m, PG, 64 * PG, MREMAP_MAYMOVE);
    CHECK("mremap", m != MAP_FAILED && m[5] == 9 && m[63 * PG] == 0, "");
    big = mmap(NULL, 1UL << 36, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS | MAP_NORESERVE, -1, 0);
    if (big != MAP_FAILED) { big[0] = 1; big[(1UL << 36) - 1] = 2; big[1UL << 35] = 3; }
    CHECK("64 GiB sparse", big != MAP_FAILED && big[(1UL << 36) - 1] == 2, "%p", big);
    if (big != MAP_FAILED) munmap(big, 1UL << 36);
    munmap(m, 64 * PG);
  }
  signal(SIGSEGV, SIG_DFL);
  signal(SIGBUS, SIG_DFL);
}

/* --- signals --- */
static volatile int got_alrm, got_usr1, usr1_on_altstack, handler_depth, max_depth;
static char altstack[65536];

static void on_alrm(int sig) { got_alrm++; }

static void on_usr1(int sig, siginfo_t *si, void *ctx)
{
  char probe;
  double d = 1.5;

  usr1_on_altstack = &probe >= altstack && &probe < altstack + sizeof(altstack);
  /* use the FP registers: the interrupted code must not see it */
  for (int i = 0; i < 100; i++) d = d * 1.0001 + i;
  got_usr1 += d > 0;
}

static void on_usr2(int sig)
{
  if (++handler_depth > max_depth) max_depth = handler_depth;
  if (handler_depth < 3) raise(SIGUSR2);
  handler_depth--;
}

static void test_signals(void)
{
  struct sigaction sa = { 0 };
  struct itimerval it = { { 0, 2000 }, { 0, 2000 } };
  stack_t ss = { .ss_sp = altstack, .ss_size = sizeof(altstack) };
  volatile double x = 0;
  volatile unsigned long n = 0;
  sigset_t set, old;
  int pfd[2];
  char c;
  struct timespec t0, t1;

  /* a timer that interrupts a loop of user code */
  sa.sa_handler = on_alrm;
  sigaction(SIGALRM, &sa, NULL);
  setitimer(ITIMER_REAL, &it, NULL);
  clock_gettime(CLOCK_MONOTONIC, &t0);
  while (got_alrm < 20 && n < 4000000000UL) { n++; x += 0.5; }
  clock_gettime(CLOCK_MONOTONIC, &t1);
  memset(&it, 0, sizeof(it));
  setitimer(ITIMER_REAL, &it, NULL);
  CHECK("itimer in a busy loop", got_alrm >= 20, "%d signals after %lu rounds", got_alrm, n);
  CHECK("fp state over signals", x == n * 0.5, "%f %lu", x, n);
  { long ms = (t1.tv_sec - t0.tv_sec) * 1000 + (t1.tv_nsec - t0.tv_nsec) / 1000000;
    CHECK("itimer period", ms >= 38 && ms < 2000, "20 x 2 ms took %ld ms", ms); }

  /* sigaltstack and SA_SIGINFO, without a restorer of our own */
  sigaltstack(&ss, NULL);
  sa.sa_sigaction = on_usr1;
  sa.sa_flags = SA_SIGINFO | SA_ONSTACK;
  sigaction(SIGUSR1, &sa, NULL);
  raise(SIGUSR1);
  CHECK("sigaltstack", got_usr1 == 1 && usr1_on_altstack, "%d %d", got_usr1, usr1_on_altstack);

  /* nested handlers */
  sa.sa_handler = on_usr2;
  sa.sa_flags = SA_NODEFER;
  sigaction(SIGUSR2, &sa, NULL);
  raise(SIGUSR2);
  CHECK("nested handlers", max_depth == 3 && handler_depth == 0, "%d", max_depth);

  /* blocked, pending, delivered at unblock */
  sigemptyset(&set); sigaddset(&set, SIGUSR1);
  sigprocmask(SIG_BLOCK, &set, &old);
  raise(SIGUSR1);
  { sigset_t pend; sigpending(&pend);
    CHECK("pending while blocked", got_usr1 == 1 && sigismember(&pend, SIGUSR1), "%d", got_usr1); }
  sigprocmask(SIG_SETMASK, &old, NULL);
  CHECK("delivered at unblock", got_usr1 == 2, "%d", got_usr1);

  /* a read that a signal interrupts: EINTR without SA_RESTART, restart with it */
  pipe(pfd);
  sa.sa_handler = on_alrm; sa.sa_flags = 0;
  sigaction(SIGALRM, &sa, NULL);
  it.it_value.tv_usec = 20000;
  setitimer(ITIMER_REAL, &it, NULL);
  errno = 0;
  CHECK("EINTR", read(pfd[0], &c, 1) == -1 && errno == EINTR, "errno %d", errno);
  sa.sa_flags = SA_RESTART;
  sigaction(SIGALRM, &sa, NULL);
  if (!fork()) { usleep(60000); write(pfd[1], "r", 1); _exit(0); }
  setitimer(ITIMER_REAL, &it, NULL);
  got_alrm = 0;
  CHECK("SA_RESTART", read(pfd[0], &c, 1) == 1 && c == 'r' && got_alrm == 1, "errno %d alrm %d", errno, got_alrm);
  wait(NULL);
  /* nanosleep goes on after a signal (restart_syscall) */
  it.it_value.tv_usec = 10000;
  setitimer(ITIMER_REAL, &it, NULL);
  clock_gettime(CLOCK_MONOTONIC, &t0);
  { struct timespec ts = { 0, 50000000 }; while (nanosleep(&ts, &ts) == -1 && errno == EINTR); }
  clock_gettime(CLOCK_MONOTONIC, &t1);
  { long ms = (t1.tv_sec - t0.tv_sec) * 1000 + (t1.tv_nsec - t0.tv_nsec) / 1000000;
    CHECK("sleep over a signal", ms >= 50 && ms < 1000, "%ld ms", ms); }
}

/* --- threads --- */
static pthread_mutex_t mu = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t cv = PTHREAD_COND_INITIALIZER;
static long counter, turn;
static __thread long tls_var = 7;
static volatile int spin_stop;

static void *worker(void *arg)
{
  long id = (long)arg;

  tls_var += id;
  for (int i = 0; i < 2000; i++) {
    pthread_mutex_lock(&mu);
    counter++;
    pthread_mutex_unlock(&mu);
    if (i % 500 == 0) sched_yield();
  }
  return (void *)(tls_var == 7 + id ? id : -1);
}

static void *ping(void *arg)
{
  long me = (long)arg;

  for (int i = 0; i < 200; i++) {
    pthread_mutex_lock(&mu);
    while (turn != me) pthread_cond_wait(&cv, &mu);
    turn = !me;
    pthread_cond_broadcast(&cv);
    pthread_mutex_unlock(&mu);
  }
  return NULL;
}

static void *spinner(void *arg)
{
  volatile unsigned long n = 0;

  while (!spin_stop) n++;
  return (void *)n;
}

static void test_threads(void)
{
  pthread_t t[8], s;
  long ok = 1;
  void *r;
  struct timespec ts = { 0, 30000000 };

  for (long i = 0; i < 8; i++) pthread_create(&t[i], NULL, worker, (void *)i);
  for (long i = 0; i < 8; i++) { pthread_join(t[i], &r); ok &= (long)r == i; }
  CHECK("threads mutex", counter == 16000, "%ld", counter);
  CHECK("threads tls", ok && tls_var == 7, "");
  pthread_create(&t[0], NULL, ping, (void *)0);
  pthread_create(&t[1], NULL, ping, (void *)1);
  pthread_join(t[0], NULL); pthread_join(t[1], NULL);
  CHECK("condvar ping pong", 1, "");
  /* a thread that never enters the kernel must not starve the others */
  pthread_create(&s, NULL, spinner, NULL);
  nanosleep(&ts, NULL);
  spin_stop = 1;
  pthread_join(s, &r);
  CHECK("preempt a spinning thread", (unsigned long)r > 0, "");
  /* the argument order of clone(): tls is the fourth, child_tid the fifth (musl, node) */
  { static int ptid, ctid; static long tls[2]; int st = -1;
    long pid = syscall(SYS_clone, CLONE_SETTLS | CLONE_PARENT_SETTID | CLONE_CHILD_SETTID | SIGCHLD,
            0, &ptid, tls, &ctid);
    if (!pid) {
    void *tp;
    __asm__("mrs %0, tpidr_el0" : "=r" (tp));
    syscall(SYS_exit_group, (tp == tls) | (ctid == syscall(SYS_getpid)) << 1);
    }
    waitpid(pid, &st, 0);
    CHECK("clone tls and tids", WIFEXITED(st) && WEXITSTATUS(st) == 3 && ptid == pid, "%x", st); }
  /* a futex with a timeout */
  { int word = 0; struct timespec to = { 0, 5000000 };
    long e = syscall(SYS_futex, &word, FUTEX_WAIT, 0, &to, NULL, 0);
    CHECK("futex timeout", e == -1 && errno == ETIMEDOUT, "%ld errno %d", e, errno); }
}

/* --- ptrace --- */
static void test_ptrace(void)
{
  struct user_regs_struct regs, regs2;
  struct iovec iov = { &regs, sizeof(regs) };
  int st, steps = 0, moved = 0, sys = 0;
  uint64_t tls = 0;
  pid_t pid;

  pid = fork();
  if (!pid) {
    ptrace(PTRACE_TRACEME, 0, 0, 0);
    raise(SIGSTOP);
    for (volatile int i = 0; i < 1000; i++);
    syscall(SYS_getppid);
    _exit(23);
  }
  waitpid(pid, &st, 0);
  CHECK("ptrace stop", WIFSTOPPED(st) && WSTOPSIG(st) == SIGSTOP, "%x", st);
  CHECK("ptrace getregset", ptrace(PTRACE_GETREGSET, pid, NT_PRSTATUS, &iov) == 0 && iov.iov_len == sizeof(regs) && regs.pc != 0 && regs.sp != 0,
        "errno %d len %zu", errno, iov.iov_len);
  iov.iov_base = &tls; iov.iov_len = sizeof(tls);
  CHECK("ptrace tls", ptrace(PTRACE_GETREGSET, pid, NT_ARM_TLS, &iov) == 0 && tls != 0, "errno %d", errno);
  for (int i = 0; i < 50; i++) {
    if (ptrace(PTRACE_SINGLESTEP, pid, 0, 0)) break;
    waitpid(pid, &st, 0);
    if (!WIFSTOPPED(st) || WSTOPSIG(st) != SIGTRAP) break;
    iov.iov_base = &regs2; iov.iov_len = sizeof(regs2);
    ptrace(PTRACE_GETREGSET, pid, NT_PRSTATUS, &iov);
    steps++;
    moved += regs2.pc != regs.pc;
    regs = regs2;
  }
  CHECK("ptrace single step", steps == 50 && moved >= 45, "%d steps, %d moved, status %x", steps, moved, st);
  /* peek and poke */
  { long w = ptrace(PTRACE_PEEKDATA, pid, (void *)&counter, 0);
    CHECK("ptrace peek", w == counter, "%lx", w); }
  /* system call stops */
  ptrace(PTRACE_SETOPTIONS, pid, 0, PTRACE_O_TRACESYSGOOD);
  for (int i = 0; i < 8; i++) {
    ptrace(PTRACE_SYSCALL, pid, 0, 0);
    waitpid(pid, &st, 0);
    if (WIFEXITED(st)) break;
    if (WIFSTOPPED(st) && WSTOPSIG(st) == (SIGTRAP | 0x80)) {
      iov.iov_base = &regs; iov.iov_len = sizeof(regs);
      ptrace(PTRACE_GETREGSET, pid, NT_PRSTATUS, &iov);
      if (regs.regs[8] == SYS_getppid) sys++;
    }
  }
  CHECK("ptrace syscall stops", sys == 2, "%d", sys);
  if (!WIFEXITED(st)) { ptrace(PTRACE_CONT, pid, 0, 0); waitpid(pid, &st, 0); }
  CHECK("ptrace exit", WIFEXITED(st) && WEXITSTATUS(st) == 23, "%x", st);
}

/* A step over a system call ends behind it, not behind the next instruction */
void three_calls(void);
extern const char three_calls_end[];
__asm__(".text\n.global three_calls, three_calls_end\n"
        "three_calls: mov x8, #173\n svc #0\n mov x9, #1\n svc #0\n svc #0\n mov x9, #2\nthree_calls_end: ret\n");
static void test_step_over_calls(void)
{
  struct user_regs_struct regs;
  struct iovec iov = { &regs, sizeof(regs) };
  int st, steps = 0, wrong = 0;
  pid_t pid = fork();

  if (!pid) {
    ptrace(PTRACE_TRACEME, 0, 0, 0);
    raise(SIGSTOP);
    three_calls();
    _exit(0);
  }
  waitpid(pid, &st, 0);
  while (!ptrace(PTRACE_SINGLESTEP, pid, 0, 0) && waitpid(pid, &st, 0) == pid && WIFSTOPPED(st)) {
    ptrace(PTRACE_GETREGSET, pid, NT_PRSTATUS, &iov);
    if (regs.pc >= (uintptr_t)three_calls && regs.pc <= (uintptr_t)three_calls_end)
      wrong += regs.pc != (uintptr_t)three_calls + 4 * steps++;
  }
  CHECK("ptrace single step over system calls", steps == 7 && !wrong, "%d steps, %d wrong", steps, wrong);
}

// A child that waits for its tracer in SIGSTOP and then runs fn
static pid_t traced(int (*fn)(void), long options)
{
  int st;
  pid_t pid = fork();

  if (!pid) {
    ptrace(PTRACE_TRACEME, 0, 0, 0);
    raise(SIGSTOP);
    _exit(fn());
  }
  waitpid(pid, &st, 0);
  ptrace(PTRACE_SETOPTIONS, pid, 0, options | PTRACE_O_EXITKILL);
  return pid;
}

static int step_to(pid_t pid, int request)
{
  int st = 0;

  ptrace(request, pid, 0, 0);
  waitpid(pid, &st, __WALL);
  return st;
}

static int trace_pipe[2];
static int write_to_100(void) { return write(100, "x", 1) == 1 ? 0 : errno; }
static int fork_and_wait(void)
{
  pid_t q = fork();

  if (!q)
    _exit(0);
  waitpid(q, NULL, 0);
  return 0;
}
static int write_a_byte(void) { return write(trace_pipe[1], "y", 1) == 1 ? 0 : 5; }

// What a tracer sees at a system call and may change there: strace, proot, sandboxes
static void test_trace_calls(void)
{
  struct user_regs_struct regs;
  struct iovec iov = { &regs, sizeof(regs) };
  struct __ptrace_syscall_info info;
  unsigned long child = 0;
  uint64_t seen = 0, pc;
  int st;
  char c = 0;
  pid_t pid;

  if (pipe2(trace_pipe, O_NONBLOCK))
    return;
  // x0 at the entry is the first argument, and a new one counts
  pid = traced(write_to_100, PTRACE_O_TRACESYSGOOD);
  while (WIFSTOPPED(st = step_to(pid, PTRACE_SYSCALL))) {
    ptrace(PTRACE_GETREGSET, pid, NT_PRSTATUS, &iov);
    if (regs.regs[8] == SYS_write && !regs.regs[7] && !seen) {
      seen = regs.regs[0];
      regs.regs[0] = trace_pipe[1];
      ptrace(PTRACE_SETREGSET, pid, NT_PRSTATUS, &iov);
    }
  }
  CHECK("ptrace first argument of a system call", seen == 100 && read(trace_pipe[0], &c, 1) == 1 && c == 'x',
        "x0 %llx, byte %d, status %x", (unsigned long long)seen, c, st);

  // from an event in the middle of a call: its exit is next, and a step ends there, too
  pid = traced(fork_and_wait, PTRACE_O_TRACESYSGOOD | PTRACE_O_TRACEFORK);
  st = step_to(pid, PTRACE_CONT);
  ptrace(PTRACE_GETEVENTMSG, pid, 0, &child);
  memset(&info, 0, sizeof(info));
  step_to(pid, PTRACE_SYSCALL);
  ptrace(PTRACE_GET_SYSCALL_INFO, pid, sizeof(info), &info);
  CHECK("ptrace exit of a call after its event", st >> 16 == PTRACE_EVENT_FORK && info.op == PTRACE_SYSCALL_INFO_EXIT &&
        info.exit.rval == (int64_t)child, "event %d, op %d, result %lld", st >> 16, info.op, (long long)info.exit.rval);
  kill(child, SIGKILL);
  kill(pid, SIGKILL);
  while (waitpid(-1, &st, __WALL) > 0) ;

  pid = traced(fork_and_wait, PTRACE_O_TRACEFORK);
  step_to(pid, PTRACE_CONT);
  ptrace(PTRACE_GETEVENTMSG, pid, 0, &child);
  ptrace(PTRACE_GETREGSET, pid, NT_PRSTATUS, &iov);
  pc = regs.pc;
  st = step_to(pid, PTRACE_SINGLESTEP);
  ptrace(PTRACE_GETREGSET, pid, NT_PRSTATUS, &iov);
  CHECK("ptrace single step from an event", WIFSTOPPED(st) && regs.pc == pc, "status %x, moved %lld", st, (long long)(regs.pc - pc));
  kill(child, SIGKILL);
  kill(pid, SIGKILL);
  while (waitpid(-1, &st, __WALL) > 0) ;

  // from the exit of a call it runs the next instruction
  pid = traced(write_a_byte, PTRACE_O_TRACESYSGOOD);
  do {
    step_to(pid, PTRACE_SYSCALL);
    ptrace(PTRACE_GETREGSET, pid, NT_PRSTATUS, &iov);
  } while (regs.regs[8] != SYS_write);
  step_to(pid, PTRACE_SYSCALL);
  ptrace(PTRACE_GETREGSET, pid, NT_PRSTATUS, &iov);
  pc = regs.pc;
  st = step_to(pid, PTRACE_SINGLESTEP);
  ptrace(PTRACE_GETREGSET, pid, NT_PRSTATUS, &iov);
  CHECK("ptrace single step from the exit of a call", WIFSTOPPED(st) && regs.pc != pc, "status %x, moved %lld", st, (long long)(regs.pc - pc));
  kill(pid, SIGKILL);
  while (waitpid(-1, &st, __WALL) > 0) ;
  (void)!read(trace_pipe[0], &c, 1);

  // PTRACE_SYSEMU: the tracer does the call, the kernel must not
  c = 0;
  pid = traced(write_a_byte, 0);
  st = step_to(pid, PTRACE_SYSEMU);
  ptrace(PTRACE_GETREGSET, pid, NT_PRSTATUS, &iov);
  regs.regs[0] = 1;
  ptrace(PTRACE_SETREGSET, pid, NT_PRSTATUS, &iov);
  CHECK("ptrace PTRACE_SYSEMU", WIFSTOPPED(st) && !step_to(pid, PTRACE_CONT) && regs.regs[8] == SYS_write && read(trace_pipe[0], &c, 1) < 0,
        "status %x, call %llu, byte %d", st, (unsigned long long)regs.regs[8], c);
  close(trace_pipe[0]);
  close(trace_pipe[1]);
}

/* --- no memory left --- */
/* The load in look() needs two pages of this file at the same time: its own, and the one that it reads.
 * When there is only one page left for both, the OOM killer has to end the program. */
#define MIB (1 << 20)
static const unsigned char far_away[MIB] __attribute__((aligned(4096))) = { [MIB / 2] = 1 };
__attribute__((noinline, aligned(4096))) static int look(const volatile unsigned char *p) { return *p; }
static void take_all_memory(void)
{
  for (;;) {
    char *p = mmap(NULL, MIB, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);

    if (p == MAP_FAILED) return;
    for (int i = 0; i < MIB; i += 4096) p[i] = look(far_away + MIB / 2);
  }
}

/* --- the vdso: the clock without a system call --- */
static long long ts_ns(const struct timespec *t) { return t->tv_sec * 1000000000LL + t->tv_nsec; }

static void *clock_thread(void *arg)
{
  struct timespec a, b, s;
  long bad = 0;

  clock_gettime(CLOCK_MONOTONIC, &a);
  for (int i = 0; i < 20000; i++) {
    clock_gettime(CLOCK_MONOTONIC, &b);
    if (ts_ns(&b) < ts_ns(&a) || b.tv_nsec < 0 || b.tv_nsec >= 1000000000) bad++;
    a = b;
    if (i % 1000 == 0) {
      /* the system call is taken after the vdso and before the next read */
      syscall(SYS_clock_gettime, CLOCK_MONOTONIC, &s);
      clock_gettime(CLOCK_MONOTONIC, &b);
      if (ts_ns(&s) < ts_ns(&a) || ts_ns(&b) < ts_ns(&s)) bad++;
      a = b;
      sched_yield();
    }
  }
  return (void *)bad;
}

static void test_vdso(void)
{
  static const int ids[] = { CLOCK_REALTIME, CLOCK_MONOTONIC, CLOCK_MONOTONIC_RAW, CLOCK_REALTIME_COARSE,
            CLOCK_MONOTONIC_COARSE, CLOCK_BOOTTIME, CLOCK_TAI, CLOCK_PROCESS_CPUTIME_ID };
  unsigned long base = getauxval(AT_SYSINFO_EHDR);
  struct timespec a, s, b, r, rs;
  struct timeval tv;
  pthread_t t[3];
  long bad = 0;
  char name[48];

  CHECK("vdso mapped", base && !memcmp((void *)base, ELFMAG, 4) && ((Elf64_Ehdr *)base)->e_machine == EM_AARCH64,
        "%lx", base);
  for (unsigned i = 0; i < sizeof(ids) / sizeof(*ids); i++) {
    /* coarse clocks move with the tick: vdso and system call see the same value or the next */
    int coarse = ids[i] == CLOCK_REALTIME_COARSE || ids[i] == CLOCK_MONOTONIC_COARSE;
    int ra = clock_gettime(ids[i], &a);
    int rsys = syscall(SYS_clock_gettime, ids[i], &s);
    int rb = clock_gettime(ids[i], &b);

    snprintf(name, sizeof(name), "vdso clock %d", ids[i]);
    CHECK(name, !ra && !rsys && !rb && ts_ns(&a) <= ts_ns(&s) && ts_ns(&s) <= ts_ns(&b) &&
          ts_ns(&b) - ts_ns(&a) < (coarse ? 100000000 : 50000000),
          "%lld %lld %lld", ts_ns(&a), ts_ns(&s), ts_ns(&b));
    snprintf(name, sizeof(name), "vdso getres %d", ids[i]);
    CHECK(name, !clock_getres(ids[i], &r) && !syscall(SYS_clock_getres, ids[i], &rs) && ts_ns(&r) == ts_ns(&rs),
          "%lld %lld", ts_ns(&r), ts_ns(&rs));
  }
  clock_gettime(CLOCK_REALTIME, &a);
  gettimeofday(&tv, NULL);
  clock_gettime(CLOCK_REALTIME, &b);
  { long long us = tv.tv_sec * 1000000LL + tv.tv_usec;
    CHECK("vdso gettimeofday", ts_ns(&a) / 1000 <= us && us <= ts_ns(&b) / 1000, "%lld %lld %lld", ts_ns(&a), us, ts_ns(&b)); }
  CHECK("vdso bad clock", clock_gettime(12345, &a) == -1 && errno == EINVAL, "%d", errno);
  for (int i = 0; i < 3; i++) pthread_create(&t[i], NULL, clock_thread, NULL);
  for (int i = 0; i < 3; i++) { void *v; pthread_join(t[i], &v); bad += (long)v; }
  CHECK("vdso monotonic in threads", !bad, "%ld", bad);
  /* a child has the same pages */
  { pid_t pid = fork(); int st = 0;
    if (!pid) { clock_gettime(CLOCK_MONOTONIC, &b); clock_gettime(CLOCK_MONOTONIC, &a); _exit(ts_ns(&a) >= ts_ns(&b) ? 0 : 1); }
    waitpid(pid, &st, 0);
    CHECK("vdso after fork", WIFEXITED(st) && !WEXITSTATUS(st), "%x", st); }
}

static void test_misc(void)
{
  struct timespec a, b;
  char buf[64];
  int fd;

  CHECK("hwcap", (getauxval(AT_HWCAP) & 3) == 3, "%lx", getauxval(AT_HWCAP));
  CHECK("pagesz", getauxval(AT_PAGESZ) == 4096, "%lu", getauxval(AT_PAGESZ));
  CHECK("minsigstksz", getauxval(AT_MINSIGSTKSZ) >= 4720, "%lu", getauxval(AT_MINSIGSTKSZ));
  clock_gettime(CLOCK_MONOTONIC, &a);
  usleep(20000);
  clock_gettime(CLOCK_MONOTONIC, &b);
  { long us = (b.tv_sec - a.tv_sec) * 1000000 + (b.tv_nsec - a.tv_nsec) / 1000;
    CHECK("usleep", us >= 20000 && us < 500000, "%ld us", us); }
  fd = open("/proc/self/stat", O_RDONLY);
  CHECK("proc stat", fd >= 0 && read(fd, buf, sizeof(buf)) > 0, "");
  close(fd);
  { long r = syscall(SYS_getrandom, buf, 16, 0); CHECK("getrandom", r == 16, "%ld", r); }
  { long r = syscall(500, 0); CHECK("ENOSYS", r == -1 && errno == ENOSYS, "%ld %d", r, errno); }
}

// BPF maps that a program can map: the kernel refuses them, or their pages survive the end of a
// process that has them. Only the kernel of a node has BPF. A BPF array stopped the whole machine.
static void test_bpf_maps(void)
{
  static const struct { const char *name; int type, key, value, entries, flags; } maps[] = {
    { "array", BPF_MAP_TYPE_ARRAY, 4, PG, 16, BPF_F_MMAPABLE },
    { "ring buffer", BPF_MAP_TYPE_RINGBUF, 0, 0, PG, 0 },
    { "user ring buffer", BPF_MAP_TYPE_USER_RINGBUF, 0, 0, PG, 0 },
    { "arena", 33 /* BPF_MAP_TYPE_ARENA, not in older headers */, 0, 0, 16, BPF_F_MMAPABLE },
  };

  for (int i = 0; i < sizeof(maps) / sizeof(maps[0]); i++) {
    char name[64];
    int bad = 0;

    for (int round = 0; round < 3; round++) {
      union bpf_attr attr = { .map_type = maps[i].type, .key_size = maps[i].key, .value_size = maps[i].value,
        .max_entries = maps[i].entries, .map_flags = maps[i].flags };
      int st = 0, fd = syscall(SYS_bpf, BPF_MAP_CREATE, &attr, sizeof(attr));
      volatile char *p;

      if (fd < 0)
        continue;
      p = mmap(NULL, PG, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
      if (p != MAP_FAILED) {
        pid_t pid;

        *p = 1;
        if (!(pid = fork())) { *p = 2; _exit(0); }
        waitpid(pid, &st, 0);
        bad += st || *p != 2;
        munmap((void *)p, PG);
      }
      close(fd);
    }
    usleep(20000);  // a worker of the kernel frees the maps
    snprintf(name, sizeof(name), "bpf %s", maps[i].name);
    CHECK(name, !bad, "%d of 3", bad);
  }
}

// A program that uses 8 bytes of stack calls one that uses all 512 (a tail call). In the interpreter
// both have the same stack: a kernel that made it for the first program only lets the second one
// write over the registers and what the kernel has next to them.
static void test_bpf_tail_call(void)
{
#define INSN(c, d, s, o, i) ((struct bpf_insn) { .code = (c), .dst_reg = (d), .src_reg = (s), .off = (o), .imm = (i) })
#define LOAD(insns, n) ({ union bpf_attr a = { .prog_type = BPF_PROG_TYPE_SOCKET_FILTER, .insns = (uintptr_t)(insns), \
    .insn_cnt = (n), .license = (uintptr_t)"GPL" }; (int)syscall(SYS_bpf, BPF_PROG_LOAD, &a, sizeof(a)); })
  union bpf_attr attr = { .map_type = BPF_MAP_TYPE_PROG_ARRAY, .key_size = 4, .value_size = 4, .max_entries = 1 };
  int map = syscall(SYS_bpf, BPF_MAP_CREATE, &attr, sizeof(attr)), first, second, n = 0, bad = 0, key = 0;
  struct bpf_insn insns[200];
  char packet[64] = { 0 };

  if (map < 0)
    return;
  // the second program fills its stack and returns the sum of what it finds there
  for (int i = 1; i <= 64; i++)
    insns[n++] = INSN(BPF_ST | BPF_MEM | BPF_DW, 10, 0, -8 * i, i);
  insns[n++] = INSN(BPF_ALU64 | BPF_MOV | BPF_K, 0, 0, 0, 0);
  for (int i = 1; i <= 64; i++) {
    insns[n++] = INSN(BPF_LDX | BPF_MEM | BPF_DW, 1, 10, -8 * i, 0);
    insns[n++] = INSN(BPF_ALU64 | BPF_ADD | BPF_X, 0, 1, 0, 0);
  }
  insns[n++] = INSN(BPF_JMP | BPF_EXIT, 0, 0, 0, 0);
  second = LOAD(insns, n);

  n = 0;
  insns[n++] = INSN(BPF_ST | BPF_MEM | BPF_DW, 10, 0, -8, 1);
  insns[n++] = INSN(BPF_LD | BPF_IMM | BPF_DW, 2, BPF_PSEUDO_MAP_FD, 0, map);
  insns[n++] = INSN(0, 0, 0, 0, 0);
  insns[n++] = INSN(BPF_ALU64 | BPF_MOV | BPF_K, 3, 0, 0, 0);
  insns[n++] = INSN(BPF_JMP | BPF_CALL, 0, 0, 0, BPF_FUNC_tail_call);
  insns[n++] = INSN(BPF_ALU64 | BPF_MOV | BPF_K, 0, 0, 0, 0);
  insns[n++] = INSN(BPF_JMP | BPF_EXIT, 0, 0, 0, 0);
  first = LOAD(insns, n);

  attr = (union bpf_attr) { .map_fd = map, .key = (uintptr_t)&key, .value = (uintptr_t)&second };
  CHECK("bpf programs", first >= 0 && second >= 0 && !syscall(SYS_bpf, BPF_MAP_UPDATE_ELEM, &attr, sizeof(attr)), "errno %d", errno);
  for (int i = 0; i < 100; i++) {
    attr = (union bpf_attr) { .test = { .prog_fd = first, .data_in = (uintptr_t)packet, .data_size_in = sizeof(packet) } };
    bad += syscall(SYS_bpf, BPF_PROG_TEST_RUN, &attr, sizeof(attr)) || attr.test.retval != 64 * 65 / 2;
  }
  CHECK("bpf tail call", !bad, "%d of 100, returned %u", bad, attr.test.retval);
  close(first); close(second); close(map);
}

// Each thread takes 100 MiB and gives them back: the free pages stay in the lists of its CPU
static void *take_and_free(void *arg)
{
  size_t size = 100 << 20;
  char *p = mmap(NULL, size, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);

  for (size_t i = 0; p != MAP_FAILED && i < size; i += PG)
    p[i] = 1;
  munmap(p, size);
  return arg;
}

static void free_memory(void)
{
  pthread_t t[4];

  for (int i = 0; i < 4; i++) pthread_create(&t[i], NULL, take_and_free, NULL);
  for (int i = 0; i < 4; i++) pthread_join(t[i], NULL);
}

// The rings of tcpdump, while the RAM is full of cached files: a ring that there is can be mapped, and its
// memory comes back
static long available(void)
{
  char line[128];
  long kib = 0;
  FILE *f = fopen("/proc/meminfo", "r");

  while (fgets(line, sizeof(line), f))
    if (sscanf(line, "MemAvailable: %ld", &kib) == 1) break;
  fclose(f);
  return kib;
}

static void packet_rings(void)
{
  int version = TPACKET_V2, rings = 0, small = 0, unmapped = 0;
  long before = available(), lost;

  // Blocks of 1 MiB and 256 KiB: how many of these rings find memory is luck, as the kernel does not move
  // pages to make room. Blocks of 16 KiB: these have to work, the kernel drops cached files until they do
  static const unsigned blocks[] = { 1 << 20, 256 << 10, 16 << 10 };

  for (int i = 0; i < 60; i++) {
    unsigned block = blocks[i % 3], size = 16 << 20;
    struct tpacket_req req = { .tp_block_size = block, .tp_block_nr = size / block, .tp_frame_size = 2048, .tp_frame_nr = size / 2048 };
    int s = socket(AF_PACKET, SOCK_RAW, __builtin_bswap16(ETH_P_ALL));

    setsockopt(s, SOL_PACKET, PACKET_VERSION, &version, sizeof(version));
    if (!setsockopt(s, SOL_PACKET, PACKET_RX_RING, &req, sizeof(req))) {
      void *p = mmap(NULL, size, PROT_READ | PROT_WRITE, MAP_SHARED, s, 0);

      rings++;
      small += i % 3 == 2;
      if (p == MAP_FAILED) unmapped++;
      else munmap(p, size);
    }
    close(s);
  }
  lost = before - available();
  CHECK("packet rings with small blocks", small == 20, "%d of 20", small);
  CHECK("packet rings can be mapped", !unmapped, "%d of %d not", unmapped, rings);
  CHECK("packet rings give their memory back", lost < 1024, "%ld KiB lost", lost);
}

static double seconds(void)
{
  struct timespec t;

  clock_gettime(CLOCK_MONOTONIC, &t);
  return t.tv_sec + t.tv_nsec / 1e9;
}

// How long does a process on the same CPU wait that wants to run every 5 ms?
static void hold(const char *name, int fd, off_t at, size_t size, int times)
{
  static char buf[1 << 20];
  static struct iovec io[1024];
  double *longest = mmap(NULL, PG, PROT_READ | PROT_WRITE, MAP_SHARED | MAP_ANONYMOUS, -1, 0), start, took;
  ssize_t r = 0;
  pid_t other = fork();

  if (!other)
    for (double last = seconds(), now;; last = now) {
      usleep(5000);
      now = seconds();
      if (now - last > *longest) *longest = now - last;
    }
  for (int i = 0; i < 1024; i++) io[i] = (struct iovec){ buf, sizeof(buf) };
  usleep(30000);
  *longest = 0;
  start = seconds();
  for (int i = 0; i < times && r >= 0; i++) r = preadv(fd, io, size / sizeof(buf), at);
  took = seconds() - start;
  usleep(20000);
  kill(other, SIGKILL);
  waitpid(other, NULL, 0);
  CHECK(name, r == (ssize_t)size && *longest < took / 4, "%zd of %zu bytes, %.3f of %.3f s", r, size, *longest, took);
}

// Interrupts are polled: a call that never does would keep the CPU, and many in a row, too
static void long_calls(void)
{
  void *empty = mmap(NULL, 1UL << 39, PROT_READ, MAP_PRIVATE | MAP_ANONYMOUS | MAP_NORESERVE, -1, 0);
  cpu_set_t set;

  CPU_ZERO(&set);
  CPU_SET(0, &set);
  sched_setaffinity(0, sizeof(set), &set);
  hold("a long read of /dev/urandom", open("/dev/urandom", O_RDONLY), 0, 400 << 20, 1);
  hold("long reads of pagemap", open("/proc/self/pagemap", O_RDONLY), (uintptr_t)empty / PG * 8, 512 << 20, 4);
}

int main(int argc, char **argv)
{
  const char *which = argc > 1 ? argv[1] : "all";
  int all = !strcmp(which, "all");

  if (all || !strcmp(which, "misc")) test_misc();
  if (all || !strcmp(which, "vdso")) test_vdso();
  if (all || !strcmp(which, "mm")) test_mm();
  if (all || !strcmp(which, "signals")) test_signals();
  if (all || !strcmp(which, "threads")) test_threads();
  if (all || !strcmp(which, "bpf")) { test_bpf_maps(); test_bpf_tail_call(); }
  if (all || !strcmp(which, "ptrace")) { test_ptrace(); test_step_over_calls(); test_trace_calls(); }
  if (!strcmp(which, "take-all-memory")) take_all_memory();
  if (!strcmp(which, "free-memory")) free_memory();
  if (!strcmp(which, "long-calls")) long_calls();
  if (!strcmp(which, "packet-rings")) packet_rings();
  printf(failed ? "ktest: %d FAILED\n" : "ktest: all ok\n", failed);
  return failed != 0;
}
