// Small loops that measure the kernel, the same source for linux/arm64 and linux/386
// (static, musl): kbench <what> <n>
#define _GNU_SOURCE
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/syscall.h>
#include <sys/wait.h>
#include <unistd.h>

int main(int argc, char **argv)
{
  const char *what = argc > 1 ? argv[1] : "";
  long n = argc > 2 ? atol(argv[2]) : 1;
  long i;

  if (!strcmp(what, "getpid")) {
    /* the bare system call: syscall() of musl is ~80 instructions */
    for (i = 0; i < n; i++) {
#if defined(__aarch64__)
      register long x8 __asm__("x8") = SYS_getpid;
      register long x0 __asm__("x0");
      __asm__ volatile("svc 0" : "=r"(x0) : "r"(x8) : "memory");
#elif defined(__i386__)
      long r;
      __asm__ volatile("int $0x80" : "=a"(r) : "a"(SYS_getpid) : "memory");
#else
      syscall(SYS_getpid);
#endif
    }
  } else if (!strcmp(what, "fork")) {
    /* fork, exec of /bin/true, wait */
    for (i = 0; i < n; i++) {
      int st;
      pid_t pid = fork();

      if (!pid) {
        execl("/bin/true", "true", (char *)0);
        _exit(127);
      }
      if (pid < 0 || waitpid(pid, &st, 0) != pid || st)
        return 1;
    }
  } else if (!strcmp(what, "fault")) {
    /* n page faults on fresh anonymous memory, 1024 pages per mapping */
    for (i = 0; i < n; i += 1024) {
      volatile char *p = mmap(0, 1024 * 4096, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
      int j;

      if (p == MAP_FAILED)
        return 1;
      for (j = 0; j < 1024; j++)
        p[j * 4096] = 1;
      munmap((void *)p, 1024 * 4096);
    }
  } else if (!strcmp(what, "pipe")) {
    /* n round trips of one byte between two processes */
    int a[2], b[2];
    char c = 0;

    if (pipe(a) || pipe(b))
      return 1;
    if (!fork()) {
      close(a[1]);
      while (read(a[0], &c, 1) == 1)
        write(b[1], &c, 1);
      _exit(0);
    }
    close(a[0]);
    for (i = 0; i < n; i++)
      if (write(a[1], &c, 1) != 1 || read(b[0], &c, 1) != 1)
        return 1;
    close(a[1]);
    wait(0);
  } else if (!strcmp(what, "mmap")) {
    /* mmap and munmap of a mapping that is never touched */
    for (i = 0; i < n; i++) {
      void *p = mmap(0, 16 * 4096, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);

      if (p == MAP_FAILED)
        return 1;
      munmap(p, 16 * 4096);
    }
  } else if (!strcmp(what, "work")) {
    /* user code with memory accesses: a xorshift over a table of 1 MiB */
    static uint32_t t[1 << 18];
    uint32_t x = 2463534242u, s = 0;

    for (i = 0; i < n; i++) {
      x ^= x << 13; x ^= x >> 17; x ^= x << 5;
      s += t[x >> 14]++;
    }
    printf("work %u\n", s);
  } else {
    return 2;
  }
  return 0;
}
