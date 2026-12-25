// /init for the snapshot test: asks the kernel for a snapshot (system call 244 of
// arch/wasm) and runs /after in every kernel that starts from it.
#include <stdio.h>
#include <errno.h>
#include <sys/mount.h>
#include <sys/syscall.h>
#include <unistd.h>

int main(void)
{
  long r;

  mount("proc", "/proc", "proc", 0, 0);
  mount("tmp", "/tmp", "tmpfs", 0, 0);
  printf("before the snapshot\n");
  fflush(stdout);
  r = syscall(244);
  if (r != 1) {
    printf("snapshot: %ld, errno %d\n", r, errno);
    return 1;
  }
  execl("/bin/sh", "sh", "/after", (char *)0);
  return 2;
}
