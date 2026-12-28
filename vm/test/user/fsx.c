// Random operations on the files of a directory of tabfs, each checked against a copy in memory, as fsx does
// it for other file systems (static):
//   fsx <dir> <seed> <steps>     goes on with the files that it finds there. After a sync of the directory
//                                it prints them ("STATE name=size:hash:names ..."): what a volume must have then
//   fsx <dir> busy <syncs>       syncs the directory while other processes append, rename and replace
// The last line is "GOOD", or "FAIL" with the steps before it.
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/sendfile.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/uio.h>
#include <sys/wait.h>
#include <unistd.h>

#define PAGE 4096ul
#define MAX (300 * 1024) // the largest file
#define FILES 12
#define NAMES 16

// a file, which may have several names, or none while it is open
static struct file {
  int used, fd, names;
  size_t size;
  uint8_t *data;
  int behind; // the program wrote behind the end of the file, through a mapping
} files[FILES];
static int file_of[NAMES]; // by name: the file, or -1
static const char *dir;
static int step, drop;

static uint64_t state;
static uint32_t rnd(uint32_t n) {
  state = state * 6364136223846793005ull + 1442695040888963407ull;
  return (uint32_t)((state >> 33) % n);
}

static char history[32][120];
static int steps;
#define LOG(...) snprintf(history[steps++ % 32], sizeof(history[0]), __VA_ARGS__)

static void fail(const char *what, int i, size_t at) {
  printf("FAIL step %d: %s, file %d at %zu, size %zu: %s\n", step, what, i, at, i >= 0 ? files[i].size : 0, strerror(errno));
  for (int k = steps > 32 ? steps - 32 : 0; k < steps; k++) printf("  %s\n", history[k % 32]);
  exit(1);
}

static const char *name(int n) {
  static char b[2][300];
  static int k;
  k = !k;
  snprintf(b[k], sizeof(b[k]), "%s/%s%d", dir, n % 3 ? "" : "sub/", n);
  return b[k];
}

// an offset up to max, often at a page or beside one
static size_t offset(size_t max) {
  size_t o = rnd(max + 1);
  switch (rnd(4)) {
    case 0: o &= ~(PAGE - 1); break;
    case 1: o = (o & ~(PAGE - 1)) + rnd(3) - (o > PAGE); break;
  }
  return o > max ? max : o;
}

static int any(void) {
  int c[FILES], n = 0;
  for (int i = 0; i < FILES; i++) if (files[i].used) c[n++] = i;
  return n ? c[rnd(n)] : -1;
}

static void grow(struct file *f, size_t size) {
  if (size <= f->size) return;
  memset(f->data + f->size, 0, size - f->size);
  f->size = size;
}

static void named(int n, int i) { file_of[n] = i; files[i].used = 1; files[i].names = 1; files[i].behind = 0; }

// the name is gone; a file without a name may stay open
static void unnamed(int n) {
  int i = file_of[n];
  file_of[n] = -1;
  if (i >= 0 && !--files[i].names && rnd(2)) { close(files[i].fd); files[i].used = 0; }
}

// reads n bytes at a in one of several ways
static void check(int i, size_t a, size_t n) {
  static uint8_t b[MAX + 1];
  struct file *f = &files[i];
  if (a >= f->size) return;
  if (a + n > f->size) n = f->size - a;
  if (!n) return;
  ssize_t r = n;
  switch (rnd(3)) {
    case 0: {
      size_t from = a & ~(PAGE - 1);
      uint8_t *m = mmap(NULL, a + n - from, PROT_READ, MAP_SHARED, f->fd, from);
      if (m == MAP_FAILED) fail("mmap", i, a);
      memcpy(b, m + a - from, n);
      if (!f->behind && a + n == f->size) for (size_t k = f->size; k & (PAGE - 1); k++) if (m[k - from]) fail("bytes behind the end", i, k);
      munmap(m, a + n - from);
      break;
    }
    case 1: r = preadv(f->fd, (struct iovec[]){{b, n / 2}, {b + n / 2, n - n / 2}}, 2, a); break;
    default: r = pread(f->fd, b, n, a);
  }
  if (r != (ssize_t)n) fail("a short read", i, a);
  for (size_t k = 0; k < n; k++) if (b[k] != f->data[a + k]) { errno = 0; fail("wrong data", i, a + k); }
}

static void create(void) {
  int n = rnd(NAMES), i = 0;
  while (i < FILES && files[i].used) i++;
  if (i == FILES) return;
  if (file_of[n] >= 0) { if (unlink(name(n)) < 0) fail("unlink", file_of[n], n); unnamed(n); }
  LOG("%d: create %d as file %d", step, n, i);
  files[i].fd = open(name(n), O_RDWR | O_CREAT | O_EXCL, 0644);
  if (files[i].fd < 0) fail("create", -1, n);
  files[i].size = 0;
  named(n, i);
}

static void write_some(int i) {
  static uint8_t b[MAX];
  struct file *f = &files[i];
  size_t a = offset(rnd(3) ? f->size : MAX - 1), n = 1 + rnd(rnd(3) ? 9000 : 70000);
  if (a >= MAX) return;
  if (a + n > MAX) n = MAX - a;
  for (size_t k = 0; k < n; k++) b[k] = 1 + rnd(255);
  LOG("%d: write file %d %zu+%zu, size %zu", step, i, a, n, f->size);
  if (pwrite(f->fd, b, n, a) != (ssize_t)n) fail("write", i, a);
  grow(f, a + n);
  memcpy(f->data + a, b, n);
}

// through a mapping, also behind the end in the last page: nobody may see those bytes later
static void write_mapped(int i) {
  struct file *f = &files[i];
  if (!f->size) return;
  size_t a = offset(f->size - 1), n = 1 + rnd(9000), from = a & ~(PAGE - 1);
  size_t end = rnd(2) ? f->size : (f->size + PAGE - 1) & ~(PAGE - 1);
  if (a + n > end) n = end - a;
  LOG("%d: mapped write file %d %zu+%zu, size %zu", step, i, a, n, f->size);
  uint8_t *m = mmap(NULL, a + n - from, PROT_READ | PROT_WRITE, MAP_SHARED, f->fd, from);
  if (m == MAP_FAILED) fail("mmap", i, a);
  for (size_t k = 0; k < n; k++) {
    uint8_t x = 1 + rnd(255);
    m[a - from + k] = x;
    if (a + k < f->size) f->data[a + k] = x;
    else f->behind = 1;
  }
  if (!rnd(3)) msync(m, a + n - from, MS_SYNC);
  munmap(m, a + n - from);
}

static void resize(int i) {
  struct file *f = &files[i];
  size_t to = offset(rnd(3) ? f->size : MAX);
  LOG("%d: truncate file %d %zu -> %zu", step, i, f->size, to);
  if (ftruncate(f->fd, to) < 0) fail("truncate", i, to);
  if (to < f->size) { f->size = to; f->behind = 0; } else grow(f, to);
}

static void allocate(int i) {
  size_t a = offset(MAX - 1), n = 1 + rnd(50000);
  int keep = !rnd(3);
  if (a + n > MAX) n = MAX - a;
  LOG("%d: fallocate file %d %zu+%zu keep %d, size %zu", step, i, a, n, keep, files[i].size);
  if (fallocate(files[i].fd, keep ? FALLOC_FL_KEEP_SIZE : 0, a, n) < 0) fail("fallocate", i, a);
  if (!keep) grow(&files[i], a + n);
}

static void copy(int i, int j) {
  size_t a = offset(files[i].size), b = offset(files[j].size), n = rnd(60000);
  if (a + n > files[i].size) n = files[i].size - a;
  if (b + n > MAX) n = MAX - b;
  if (i == j || !n) return;
  int range = rnd(2);
  LOG("%d: copy file %d %zu -> file %d %zu +%zu", step, i, a, j, b, n);
  loff_t from = a, to = b;
  lseek(files[j].fd, b, SEEK_SET);
  for (size_t k = 0; k < n;) {
    ssize_t r = range ? copy_file_range(files[i].fd, &from, files[j].fd, &to, n - k, 0) : sendfile(files[j].fd, files[i].fd, &from, n - k);
    if (r <= 0) fail("copy", i, a + k);
    k += r;
  }
  grow(&files[j], b + n);
  memcpy(files[j].data + b, files[i].data + a, n);
}

static void rename_one(int a, int b) {
  int from = file_of[a], to = file_of[b];
  if (from < 0 || a == b) return;
  int exchange = to >= 0 && !rnd(3);
  LOG("%d: rename %d %d%s", step, a, b, exchange ? ", exchanged" : "");
  if (syscall(SYS_renameat2, AT_FDCWD, name(a), AT_FDCWD, name(b), exchange ? 2 /* RENAME_EXCHANGE */ : 0) < 0) fail("rename", from, 0);
  if (exchange) { file_of[a] = to; file_of[b] = from; }
  else if (from != to) { unnamed(b); file_of[b] = from; file_of[a] = -1; } // else two names of a file: both stay
}

static void print_state(void) {
  int d = open(dir, O_RDONLY);
  if (d < 0 || syncfs(d) < 0) fail("syncfs", -1, 0);
  close(d);
  printf("STATE");
  for (int n = 0; n < NAMES; n++) {
    if (file_of[n] < 0) continue;
    struct file *f = &files[file_of[n]];
    uint64_t h = 1469598103934665603ull;
    for (size_t i = 0; i < f->size; i++) h = (h ^ f->data[i]) * 1099511628211ull;
    printf(" %s%d=%zu:%016llx:%d", n % 3 ? "" : "sub/", n, f->size, (unsigned long long)h, f->names);
  }
  printf("\n");
}

static void find_files(void) {
  struct stat st, other;
  int k = 0;
  for (int n = 0; n < NAMES; n++) {
    file_of[n] = -1;
    if (stat(name(n), &st) < 0) continue;
    for (int m = 0; m < n && file_of[n] < 0; m++) if (file_of[m] >= 0 && !stat(name(m), &other) && other.st_ino == st.st_ino) { file_of[n] = file_of[m]; files[file_of[m]].names++; }
    if (file_of[n] >= 0) continue;
    if (k == FILES) { unlink(name(n)); continue; }
    files[k].fd = open(name(n), O_RDWR);
    files[k].size = st.st_size;
    if (files[k].fd < 0 || st.st_size > MAX || pread(files[k].fd, files[k].data, MAX, 0) != st.st_size) fail("the first read", k, 0);
    named(n, k++);
  }
}

static int random_steps(int count) {
  struct stat st;
  char sub[300];
  mkdir(dir, 0755);
  snprintf(sub, sizeof(sub), "%s/sub", dir);
  mkdir(sub, 0755);
  drop = open("/proc/sys/vm/drop_caches", O_WRONLY);
  for (int i = 0; i < FILES; i++) files[i].data = malloc(MAX);
  find_files();
  for (step = 0; step < count; step++) {
    int i = any(), op = i < 0 ? 0 : rnd(27), a = rnd(NAMES), b = rnd(NAMES);
    switch (op) {
      case 0: case 1: create(); break;
      case 2: case 3: case 4: case 5: case 6: write_some(i); break;
      case 7: case 8: case 9: resize(i); break;
      case 10: case 11: write_mapped(i); break;
      case 12: allocate(i); break;
      case 13: rename_one(a, b); break;
      case 14:
        if (file_of[a] < 0 || file_of[b] >= 0) break;
        LOG("%d: link %d %d", step, a, b);
        if (link(name(a), name(b)) < 0) fail("link", file_of[a], 0);
        file_of[b] = file_of[a];
        files[file_of[a]].names++;
        break;
      case 15:
        if (file_of[a] < 0) break;
        LOG("%d: unlink %d of file %d", step, a, file_of[a]);
        if (unlink(name(a)) < 0) fail("unlink", file_of[a], 0);
        unnamed(a);
        break;
      case 16: copy(i, any()); break;
      case 17: case 18: // its pages go to the host, and maybe out of the memory
        LOG("%d: write back file %d", step, i);
        if (!rnd(3)) sync_file_range(files[i].fd, 0, 0, SYNC_FILE_RANGE_WAIT_BEFORE | SYNC_FILE_RANGE_WRITE | SYNC_FILE_RANGE_WAIT_AFTER);
        if (!rnd(3)) posix_fadvise(files[i].fd, 0, 0, POSIX_FADV_DONTNEED);
        break;
      case 19:
        if (rnd(6)) break;
        LOG("%d: drop caches", step);
        for (int k = 0; k < FILES; k++) if (files[k].used && rnd(4)) sync_file_range(files[k].fd, 0, 0, SYNC_FILE_RANGE_WAIT_BEFORE | SYNC_FILE_RANGE_WRITE | SYNC_FILE_RANGE_WAIT_AFTER);
        if (write(drop, "3", 1) != 1) fail("drop_caches", -1, 0);
        break;
      case 20:
        if (fstat(files[i].fd, &st) < 0 || (size_t)st.st_size != files[i].size || (int)st.st_nlink != files[i].names) fail("stat", i, st.st_nlink);
        break;
      case 21: if (!rnd(12)) { LOG("%d: state", step); print_state(); } break;
      default: check(i, offset(files[i].size), rnd(60000));
    }
  }
  for (int i = 0; i < FILES; i++) if (files[i].used) for (size_t a = 0; a < files[i].size; a += 50000) check(i, a, 50000);
  return 0;
}

// What a crash must not leave behind, and so no sync may show: a file that is gone while it gets another name
// (or there twice after a rename), a file that is replaced by a rename and is not whole, a log with bytes that nobody appended, and a
// counter that is ahead of the log.
#define DIRS 24
#define MOVED 40

static void append(void) {
  uint64_t b[64], n = 0;
  int log = open("log", O_WRONLY | O_CREAT | O_APPEND, 0644), head = open("head", O_WRONLY | O_CREAT, 0644);
  while (n < 4000000) {
    int m = 1 + n % 64;
    for (int i = 0; i < m; i++) b[i] = ++n;
    if (write(log, b, m * 8) != m * 8 || pwrite(head, &n, 8, 0) != 8) _exit(1);
  }
}

static void move(void) {
  char from[40], to[40];
  int at[MOVED] = {0};
  for (;;) {
    int i = rnd(MOVED), d = rnd(DIRS);
    snprintf(from, sizeof(from), "d%d/f%d", at[i], i);
    snprintf(to, sizeof(to), "d%d/f%d", d, i);
    if (d == at[i]) continue;
    if (i % 2 ? link(from, to) < 0 || unlink(from) < 0 : rename(from, to) < 0) _exit(1);
    at[i] = d;
  }
}

static void replace(void) {
  char b[5000];
  for (int n = 0;; n++) {
    int fd = open("whole.new", O_WRONLY | O_CREAT | O_TRUNC, 0644);
    memset(b, 'a' + n % 26, sizeof(b));
    if (write(fd, b, sizeof(b)) != sizeof(b) || close(fd) < 0 || rename("whole.new", "whole") < 0) _exit(1);
  }
}

// a file that is written while its name goes: the locks of the file, of its directory and of the sync
static void overwrite(void) {
  for (;;) {
    int fd = open("gone", O_WRONLY | O_CREAT, 0644);
    for (int i = 0; i < 20; i++) if (pwrite(fd, &i, sizeof(i), rnd(20000)) < 0) _exit(1);
    close(fd);
  }
}

static void delete(void) { for (;;) if (unlink("gone") < 0 && errno != ENOENT) _exit(1); }

#define BUSY 5

static int busy(int syncs) {
  void (*const work[BUSY])(void) = {append, move, replace, overwrite, delete};
  char p[40];
  pid_t pids[BUSY];
  if (chdir(dir) < 0) return 1;
  for (int i = 0; i < DIRS; i++) { snprintf(p, sizeof(p), "d%d", i); mkdir(p, 0755); }
  for (int i = 0; i < MOVED; i++) { snprintf(p, sizeof(p), "d0/f%d", i); close(open(p, O_WRONLY | O_CREAT, 0644)); }
  int d = open(".", O_RDONLY);
  for (int i = 0; i < BUSY; i++) if (!(pids[i] = fork())) { work[i](); _exit(0); }
  for (int i = 0; i < syncs; i++) { usleep(3000); if (syncfs(d) < 0) return 1; }
  for (int i = 0; i < BUSY; i++) {
    int status;
    kill(pids[i], SIGKILL);
    if (waitpid(pids[i], &status, 0) != pids[i] || (WIFEXITED(status) && WEXITSTATUS(status))) { printf("FAIL process %d\n", i); return 1; }
  }
  return 0;
}

int main(int argc, char **argv) {
  if (argc < 4) return 2;
  setvbuf(stdout, NULL, _IOLBF, 0);
  dir = argv[1];
  state = strtoull(argv[2], NULL, 10) * 7919 + 1;
  int failed = strcmp(argv[2], "busy") ? random_steps(atoi(argv[3])) : busy(atoi(argv[3]));
  if (!failed) printf("GOOD\n");
  return failed;
}
