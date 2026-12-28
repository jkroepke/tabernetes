// SPDX-License-Identifier: MIT
// What a root file system of a pod must do, checked from inside: fs.test.mjs runs it as the
// container of a pod. One line per check: "ok <name>" or
// "FAIL <name>: ...", then "image <hash> <entries>" (the tree of the image as stat, readlink
// and read see it) and "fstest done".
//   zig cc -target aarch64-linux-musl -static -O2 -o fstest fstest.c
#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <ftw.h>
#include <grp.h>
#include <sched.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>
#include <sys/file.h>
#include <sys/inotify.h>
#include <sys/mman.h>
#include <sys/mount.h>
#include <sys/sendfile.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/statfs.h>
#include <sys/syscall.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <sys/xattr.h>

static int fails;
static const char *cur;
#define CHECK(c) do { if (!(c)) { printf("FAIL %s: %s (line %d, errno %d %s)\n", cur, #c, __LINE__, errno, strerror(errno)); fails++; return; } } while (0)
#define RUN(f) do { cur = #f; int before = fails; errno = 0; f(); if (fails == before) printf("ok %s\n", cur); fflush(stdout); } while (0)

static uint64_t hash, sum; // of the entry, and of all entries in any order
static long entries;
static time_t start;
static int list; // FSTEST_LIST: a line per entry of the image
static void mix(const void *p, size_t n) { const unsigned char *b = p; while (n--) hash = (hash ^ *b++) * 1099511628211ull; }
static void mixn(uint64_t v) { mix(&v, sizeof(v)); }

static int visit(const char *path, const struct stat *st, int type, struct FTW *f) {
  (void)type; (void)f;
  char buf[65536];
  entries++;
  sum += hash;
  hash = 1469598103934665603ull;
  if (list) printf("L %s %o %d %d %lld %lld\n", path, st->st_mode, st->st_uid, st->st_gid, (long long)(S_ISDIR(st->st_mode) ? 0 : st->st_size), (long long)(st->st_mtime < start - 3600 ? st->st_mtime : 0));
  mix(path, strlen(path));
  mixn(st->st_mode); mixn(st->st_uid); mixn(st->st_gid);
  if (st->st_mtime < start - 3600) mixn(st->st_mtime);
  if (S_ISLNK(st->st_mode)) {
    ssize_t n = readlink(path, buf, sizeof(buf));
    if (n < 0 || n != st->st_size) { printf("FAIL image: readlink %s %zd size %lld\n", path, n, (long long)st->st_size); fails++; return 0; }
    mix(buf, n);
  } else if (S_ISREG(st->st_mode)) {
    mixn(st->st_size);
    int fd = open(path, O_RDONLY);
    if (fd < 0) { printf("FAIL image: open %s: %s\n", path, strerror(errno)); fails++; return 0; }
    off_t total = 0; ssize_t n;
    while ((n = read(fd, buf, sizeof(buf))) > 0) { mix(buf, n); total += n; }
    close(fd);
    if (n < 0 || total != st->st_size) { printf("FAIL image: read %s: %lld of %lld\n", path, (long long)total, (long long)st->st_size); fails++; }
  }
  return 0;
}

static int put(const char *path, const char *s) {
  int fd = open(path, O_WRONLY | O_CREAT | O_TRUNC, 0644);
  if (fd < 0) return -1;
  ssize_t n = write(fd, s, strlen(s));
  close(fd);
  return n == (ssize_t)strlen(s) ? 0 : -1;
}
static int same(const char *path, const char *s) {
  char b[4096] = {0};
  int fd = open(path, O_RDONLY);
  if (fd < 0) return 0;
  ssize_t n = read(fd, b, sizeof(b) - 1);
  close(fd);
  return n == (ssize_t)strlen(s) && !memcmp(b, s, n);
}
static void drop_caches(void) {
  sync();
  int fd = open("/proc/sys/vm/drop_caches", O_WRONLY);
  if (fd >= 0) { if (write(fd, "3\n", 2) < 0) {} close(fd); }
}

static void new_file(void) {
  CHECK(put("a", "hello") == 0);
  CHECK(same("a", "hello"));
  int fd = open("a", O_WRONLY | O_APPEND);
  CHECK(fd >= 0);
  CHECK(write(fd, " world", 6) == 6);
  CHECK(fsync(fd) == 0);
  CHECK(fdatasync(fd) == 0);
  close(fd);
  CHECK(same("a", "hello world"));
  struct stat st;
  CHECK(stat("a", &st) == 0 && st.st_size == 11 && S_ISREG(st.st_mode) && (st.st_mode & 0777) == 0644);
  CHECK(open("a", O_WRONLY | O_CREAT | O_EXCL, 0644) < 0 && errno == EEXIST);
  CHECK(open("nothing", O_RDONLY) < 0 && errno == ENOENT);
}

// a file of the image is changed in place: the rest of it stays, also after the caches went
static void image_file(void) {
  struct stat st;
  CHECK(stat("/etc/services", &st) == 0 || stat("/etc/passwd", &st) == 0);
  const char *path = access("/etc/services", F_OK) == 0 ? "/etc/services" : "/etc/passwd";
  CHECK(stat(path, &st) == 0 && st.st_size > 64);
  char *before = malloc(st.st_size), *after = malloc(st.st_size);
  int fd = open(path, O_RDWR);
  CHECK(fd >= 0);
  CHECK(pread(fd, before, st.st_size, 0) == st.st_size);
  CHECK(pwrite(fd, "XYZ", 3, 40) == 3);
  memcpy(before + 40, "XYZ", 3);
  CHECK(pread(fd, after, st.st_size, 0) == st.st_size && !memcmp(before, after, st.st_size));
  drop_caches();
  memset(after, 0, st.st_size);
  CHECK(pread(fd, after, st.st_size, 0) == st.st_size && !memcmp(before, after, st.st_size));
  // shorter, then longer: what was cut does not come back
  off_t cut = st.st_size > 5000 ? 4500 : 50;
  CHECK(ftruncate(fd, cut) == 0);
  drop_caches();
  CHECK(ftruncate(fd, st.st_size) == 0);
  CHECK(pread(fd, after, st.st_size, 0) == st.st_size && !memcmp(before, after, cut));
  for (off_t i = cut; i < st.st_size; i++) CHECK(after[i] == 0);
  close(fd);
  // chmod, chown, times of a file of the image
  CHECK(chmod("/etc/hostname", 0600) == 0 || errno == ENOENT);
  CHECK(chmod("/etc/group", 0640) == 0 && chown("/etc/group", 12, 34) == 0);
  struct timespec ts[2] = {{1000000000, 0}, {1100000000, 0}};
  CHECK(utimensat(AT_FDCWD, "/etc/group", ts, 0) == 0);
  CHECK(stat("/etc/group", &st) == 0 && (st.st_mode & 07777) == 0640 && st.st_uid == 12 && st.st_gid == 34 && st.st_mtime == 1100000000);
  CHECK(chown("/etc/group", 0, 0) == 0);
  free(before); free(after);
}

static void truncate_sparse(void) {
  int fd = open("sparse", O_RDWR | O_CREAT | O_TRUNC, 0644);
  CHECK(fd >= 0);
  CHECK(ftruncate(fd, 200 << 20) == 0);
  CHECK(pwrite(fd, "middle", 6, 100 << 20) == 6);
  char b[8192];
  CHECK(pread(fd, b, 4096, 50 << 20) == 4096);
  for (int i = 0; i < 4096; i++) CHECK(b[i] == 0);
  CHECK(pread(fd, b, 6, 100 << 20) == 6 && !memcmp(b, "middle", 6));
  struct stat st;
  CHECK(fstat(fd, &st) == 0 && st.st_size == 200 << 20);
  // a page that was written back: cut inside it, grow again, zeroes behind the cut
  memset(b, 'x', sizeof(b));
  CHECK(pwrite(fd, b, 8192, 0) == 8192);
  drop_caches();
  CHECK(ftruncate(fd, 1000) == 0);
  drop_caches();
  CHECK(ftruncate(fd, 8192) == 0);
  CHECK(pread(fd, b, 8192, 0) == 8192);
  for (int i = 0; i < 8192; i++) CHECK(b[i] == (i < 1000 ? 'x' : 0));
  CHECK(posix_fallocate(fd, 0, 1 << 20) == 0);
  CHECK(fstat(fd, &st) == 0 && st.st_size == 1 << 20);
  CHECK(truncate("sparse", 0) == 0 && stat("sparse", &st) == 0 && st.st_size == 0);
  // the number of a page above 8 TiB is negative for the host
  CHECK(pwrite(fd, "near", 4, 0) == 4 && pwrite(fd, "far away", 8, 9LL << 40) == 8);
  drop_caches();
  CHECK(ftruncate(fd, (9LL << 40) + 3) == 0);
  drop_caches();
  CHECK(pread(fd, b, 5, 0) == 5 && !memcmp(b, "near", 5) && pread(fd, b, 8, 9LL << 40) == 3 && !memcmp(b, "far", 3));
  close(fd);
  CHECK(unlink("sparse") == 0);
}

static void links(void) {
  struct stat a, b;
  char t[256];
  CHECK(put("l1", "linked") == 0);
  CHECK(link("l1", "l2") == 0);
  CHECK(stat("l1", &a) == 0 && stat("l2", &b) == 0 && a.st_ino == b.st_ino && a.st_nlink == 2);
  CHECK(put("l2", "changed") == 0 && same("l1", "changed"));
  CHECK(unlink("l1") == 0 && stat("l2", &b) == 0 && b.st_nlink == 1 && same("l2", "changed"));
  CHECK(symlink("l2", "s") == 0);
  ssize_t n = readlink("s", t, sizeof(t));
  CHECK(n == 2 && !memcmp(t, "l2", 2) && same("s", "changed"));
  CHECK(lstat("s", &a) == 0 && S_ISLNK(a.st_mode) && a.st_size == 2);
  CHECK(symlink("/nowhere", "dangling") == 0 && stat("dangling", &a) < 0 && errno == ENOENT);
  // a link to a file of the image
  CHECK(link("/etc/passwd", "pw") == 0 && stat("pw", &a) == 0 && stat("/etc/passwd", &b) == 0 && a.st_ino == b.st_ino && a.st_nlink >= 2);
  CHECK(unlink("pw") == 0 && unlink("s") == 0 && unlink("dangling") == 0 && unlink("l2") == 0);
}

static void rename_open(void) {
  char b[16] = {0};
  CHECK(put("r1", "old") == 0 && put("r2", "new") == 0);
  int fd = open("r1", O_RDONLY);
  CHECK(fd >= 0);
  CHECK(rename("r2", "r1") == 0);
  CHECK(read(fd, b, 15) == 3 && !memcmp(b, "old", 3));
  CHECK(same("r1", "new") && access("r2", F_OK) < 0);
  close(fd);
  // an open file without a name
  fd = open("gone", O_RDWR | O_CREAT, 0600);
  CHECK(fd >= 0 && write(fd, "still here", 10) == 10);
  CHECK(unlink("gone") == 0 && access("gone", F_OK) < 0);
  struct stat st;
  CHECK(fstat(fd, &st) == 0 && st.st_nlink == 0 && st.st_size == 10);
  CHECK(pwrite(fd, "S", 1, 0) == 1 && pread(fd, b, 10, 0) == 10 && !memcmp(b, "Still here", 10));
  close(fd);
  // a file of the image is replaced while it is open (what a package manager does)
  fd = open("/etc/passwd", O_RDONLY);
  CHECK(fd >= 0 && put("pw.new", "root:x:0:0::/:/bin/sh\n") == 0);
  CHECK(fstat(fd, &st) == 0);
  CHECK(rename("pw.new", "/etc/passwd") == 0);
  char *old = malloc(st.st_size);
  CHECK(read(fd, old, st.st_size) == st.st_size && !memcmp(old, "root:", 5));
  CHECK(same("/etc/passwd", "root:x:0:0::/:/bin/sh\n"));
  close(fd); free(old);
  CHECK(unlink("r1") == 0);
}

static int count(const char *dir) {
  DIR *d = opendir(dir);
  if (!d) return -1;
  int n = 0;
  while (readdir(d)) n++;
  closedir(d);
  return n;
}

static void dirs(void) {
  struct stat st;
  CHECK(mkdir("d", 0755) == 0 && mkdir("d/e", 0700) == 0 && put("d/e/f", "x") == 0);
  CHECK(stat("d", &st) == 0 && S_ISDIR(st.st_mode));
  CHECK(rmdir("d") < 0 && errno == ENOTEMPTY);
  CHECK(rename("d", "d2") == 0 && same("d2/e/f", "x") && access("d", F_OK) < 0);
  CHECK(count("d2") == 3 && count("d2/e") == 3);
  CHECK(unlink("d2/e") < 0 && (errno == EISDIR || errno == EPERM));
  CHECK(unlink("d2/e/f") == 0 && rmdir("d2/e") == 0 && rmdir("d2") == 0);
  // directories of the image: one that nobody looked into yet cannot go, an emptied one can
  CHECK(rmdir("/usr/share") < 0 && (errno == ENOTEMPTY || errno == EEXIST));
  CHECK(mkdir("over", 0755) == 0 && rename("over", "/usr/share") < 0 && (errno == ENOTEMPTY || errno == EEXIST));
  CHECK(rmdir("over") == 0);
  int n = count("/etc");
  CHECK(n > 10);
  CHECK(put("/etc/fstest-new", "x") == 0 && count("/etc") == n + 1);
  CHECK(unlink("/etc/fstest-new") == 0 && count("/etc") == n);
  CHECK(rename("/var/lib", "/var/lib2") == 0 && access("/var/lib", F_OK) < 0 && count("/var/lib2") >= 2);
  CHECK(rename("/var/lib2", "/var/lib") == 0);
  // many files
  char name[64];
  CHECK(mkdir("many", 0755) == 0);
  for (int i = 0; i < 3000; i++) { snprintf(name, sizeof(name), "many/f%d", i); CHECK(put(name, "1") == 0); }
  CHECK(count("many") == 3002);
  for (int i = 0; i < 3000; i++) { snprintf(name, sizeof(name), "many/f%d", i); CHECK(unlink(name) == 0); }
  CHECK(count("many") == 2 && rmdir("many") == 0);
}

static void shared_mmap(void) {
  int fd = open("m", O_RDWR | O_CREAT | O_TRUNC, 0644);
  CHECK(fd >= 0 && ftruncate(fd, 3 * 4096) == 0);
  char *p = mmap(NULL, 3 * 4096, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
  CHECK(p != MAP_FAILED);
  memcpy(p + 4096 + 10, "mapped", 6);
  char b[8];
  CHECK(pread(fd, b, 6, 4096 + 10) == 6 && !memcmp(b, "mapped", 6));
  CHECK(pwrite(fd, "written", 7, 2 * 4096) == 7 && !memcmp(p + 2 * 4096, "written", 7));
  CHECK(msync(p, 3 * 4096, MS_SYNC) == 0);
  // a second process sees the same pages
  pid_t pid = fork();
  if (!pid) { char *q = mmap(NULL, 4096, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0); q[0] = 'C'; _exit(0); }
  int status;
  CHECK(waitpid(pid, &status, 0) == pid && WIFEXITED(status) && WEXITSTATUS(status) == 0 && p[0] == 'C');
  CHECK(munmap(p, 3 * 4096) == 0);
  drop_caches();
  CHECK(pread(fd, b, 6, 4096 + 10) == 6 && !memcmp(b, "mapped", 6) && pread(fd, b, 1, 0) == 1 && b[0] == 'C');
  close(fd);
  // a private mapping of a file of the image: a write stays in the process
  fd = open("/etc/group", O_RDONLY);
  struct stat st;
  CHECK(fd >= 0 && fstat(fd, &st) == 0);
  p = mmap(NULL, st.st_size, PROT_READ | PROT_WRITE, MAP_PRIVATE, fd, 0);
  CHECK(p != MAP_FAILED);
  char first = p[0];
  p[0] = '#';
  CHECK(pread(fd, b, 1, 0) == 1 && b[0] == first);
  munmap(p, st.st_size); close(fd);
  CHECK(unlink("m") == 0);
}

static void exec_file(void) {
  const char *src = access("/usr/bin/true", X_OK) == 0 ? "/usr/bin/true" : "/bin/busybox";
  int in = open(src, O_RDONLY), out = open("prog", O_WRONLY | O_CREAT | O_TRUNC, 0755);
  struct stat st;
  CHECK(in >= 0 && out >= 0 && fstat(in, &st) == 0);
  off_t done = 0;
  while (done < st.st_size) { ssize_t n = sendfile(out, in, NULL, st.st_size - done); CHECK(n > 0); done += n; }
  close(in); close(out);
  for (int i = 0; i < 2; i++) {
    pid_t pid = fork();
    if (!pid) { execl(i ? "./prog" : src, "true", (char *)NULL); _exit(111); }
    int status;
    CHECK(waitpid(pid, &status, 0) == pid && WIFEXITED(status) && WEXITSTATUS(status) == 0);
  }
  // a file that is written is busy for exec, and a running program for a write
  CHECK(unlink("prog") == 0);
}

static volatile sig_atomic_t signals;
static void on_signal(int sig) { (void)sig; signals++; }

// A signal is no reason for the kernel to give up while it waits for a page of a file: here it comes
// (it was blocked) before the old mask goes to a page that is not in memory.
static void signal_and_page(void) {
  const char *src = access("/usr/sbin/nginx", R_OK) == 0 ? "/usr/sbin/nginx" : "/bin/busybox";
  int fd = open(src, O_RDONLY);
  struct stat st;
  CHECK(fd >= 0 && fstat(fd, &st) == 0 && posix_fadvise(fd, 0, 0, POSIX_FADV_DONTNEED) == 0);
  char *p = mmap(NULL, st.st_size, PROT_READ | PROT_WRITE, MAP_PRIVATE, fd, 0);
  CHECK(p != MAP_FAILED);
  sigset_t set;
  sigemptyset(&set);
  sigaddset(&set, SIGUSR1);
  signal(SIGUSR1, on_signal);
  CHECK(sigprocmask(SIG_BLOCK, &set, NULL) == 0 && raise(SIGUSR1) == 0 && signals == 0);
  CHECK(syscall(SYS_rt_sigprocmask, SIG_UNBLOCK, &set, p + (st.st_size / 2 & ~4095), 8) == 0);
  CHECK(signals == 1 && p[(st.st_size / 2 & ~4095) + 1] == 1 << (SIGUSR1 - 1) >> 8);
  signal(SIGUSR1, SIG_DFL);
  munmap(p, st.st_size); close(fd);
}

static void direct(void) {
  int fd = open("direct", O_RDWR | O_CREAT | O_DIRECT, 0644);
  CHECK(fd >= 0);
  void *b;
  CHECK(posix_memalign(&b, 4096, 8192) == 0);
  memset(b, 'd', 8192);
  CHECK(pwrite(fd, b, 8192, 0) == 8192);
  memset(b, 0, 8192);
  CHECK(pread(fd, b, 4096, 4096) == 4096 && ((char *)b)[4095] == 'd');
  close(fd); free(b);
  fd = open("/etc/passwd", O_RDONLY | O_DIRECT);
  CHECK(fd >= 0);
  close(fd);
  CHECK(unlink("direct") == 0);
}

static void notify(void) {
  int in = inotify_init1(IN_NONBLOCK);
  CHECK(in >= 0 && mkdir("watch", 0755) == 0);
  CHECK(inotify_add_watch(in, "watch", IN_CREATE | IN_DELETE | IN_MODIFY | IN_MOVED_TO) >= 0);
  CHECK(put("watch/n", "1") == 0 && rename("watch/n", "watch/n2") == 0 && unlink("watch/n2") == 0);
  char b[4096];
  ssize_t n = read(in, b, sizeof(b));
  CHECK(n > 0);
  unsigned mask = 0;
  for (char *p = b; p < b + n;) { struct inotify_event *e = (void *)p; mask |= e->mask; p += sizeof(*e) + e->len; }
  CHECK((mask & (IN_CREATE | IN_DELETE | IN_MODIFY | IN_MOVED_TO)) == (IN_CREATE | IN_DELETE | IN_MODIFY | IN_MOVED_TO));
  close(in);
  CHECK(rmdir("watch") == 0);
}

static void locks(void) {
  int fd = open("lock", O_RDWR | O_CREAT, 0644);
  CHECK(fd >= 0 && flock(fd, LOCK_EX) == 0);
  struct flock fl = {.l_type = F_WRLCK, .l_whence = SEEK_SET, .l_start = 0, .l_len = 10};
  CHECK(fcntl(fd, F_SETLK, &fl) == 0);
  pid_t pid = fork();
  if (!pid) {
    int fd2 = open("lock", O_RDWR), code = 0;
    if (flock(fd2, LOCK_EX | LOCK_NB) == 0 || errno != EWOULDBLOCK) code |= 1;
    struct flock f2 = {.l_type = F_WRLCK, .l_whence = SEEK_SET, .l_start = 5, .l_len = 1};
    if (fcntl(fd2, F_SETLK, &f2) == 0 || (errno != EAGAIN && errno != EACCES)) code |= 2;
    f2.l_start = 20;
    if (fcntl(fd2, F_SETLK, &f2) != 0) code |= 4;
    _exit(code);
  }
  int status;
  CHECK(waitpid(pid, &status, 0) == pid && WIFEXITED(status));
  if (WEXITSTATUS(status)) { errno = WEXITSTATUS(status); CHECK(!"the locks in the child"); }
  CHECK(flock(fd, LOCK_UN) == 0);
  close(fd);
  CHECK(unlink("lock") == 0);
}

static void specials(void) {
  struct stat st;
  CHECK(mkfifo("fifo", 0600) == 0 && stat("fifo", &st) == 0 && S_ISFIFO(st.st_mode));
  int fd = open("fifo", O_RDWR | O_NONBLOCK);
  char b[4];
  CHECK(fd >= 0 && write(fd, "ff", 2) == 2 && read(fd, b, 4) == 2);
  close(fd);
  int s = socket(AF_UNIX, SOCK_STREAM, 0), c = socket(AF_UNIX, SOCK_STREAM, 0);
  struct sockaddr_un sa = {.sun_family = AF_UNIX, .sun_path = "sock"};
  CHECK(s >= 0 && c >= 0 && bind(s, (void *)&sa, sizeof(sa)) == 0 && listen(s, 1) == 0);
  CHECK(stat("sock", &st) == 0 && S_ISSOCK(st.st_mode));
  CHECK(connect(c, (void *)&sa, sizeof(sa)) == 0);
  int a = accept(s, NULL, NULL);
  CHECK(a >= 0 && write(c, "hi", 2) == 2 && read(a, b, 4) == 2);
  close(a); close(c); close(s);
  CHECK(unlink("sock") == 0 && unlink("fifo") == 0);
}

static void xattrs(void) {
  static const char *files[] = {"x", ".", "/etc/passwd"}, caps[20] = {1, 0, 0, 2, 0, 0x20}; // cap_net_raw=ep
  char b[64];
  CHECK(put("x", "1") == 0 && symlink("x", "xl") == 0);
  for (int i = 0; i < 3; i++) {
    const char *f = files[i];
    CHECK(setxattr(f, "user.a", "value", 5, 0) == 0 && getxattr(f, "user.a", b, sizeof(b)) == 5 && !memcmp(b, "value", 5));
    CHECK(setxattr(f, "user.a", "w", 1, XATTR_CREATE) < 0 && errno == EEXIST && setxattr(f, "user.a", "longer", 6, XATTR_REPLACE) == 0);
    CHECK(getxattr(f, "user.a", b, 3) < 0 && errno == ERANGE && listxattr(f, b, sizeof(b)) == 7 && !strcmp(b, "user.a"));
    CHECK(removexattr(f, "user.a") == 0 && getxattr(f, "user.a", b, sizeof(b)) < 0 && errno == ENODATA && listxattr(f, b, sizeof(b)) == 0);
  }
  CHECK(lsetxattr("xl", "trusted.a", "v", 1, 0) == 0 && lgetxattr("xl", "trusted.a", b, sizeof(b)) == 1 && getxattr("x", "trusted.a", b, sizeof(b)) < 0);
  // a write takes the capabilities away
  int fd = open("x", O_WRONLY);
  for (int i = 0; i < 2; i++) {
    CHECK(setxattr("x", "security.capability", caps, 20, 0) == 0 && getxattr("x", "security.capability", b, sizeof(b)) == 20 && !memcmp(b, caps, 20));
    CHECK((i ? fallocate(fd, 0, 0, 100) == 0 : write(fd, "2", 1) == 1) && getxattr("x", "security.capability", b, sizeof(b)) < 0 && errno == ENODATA);
  }
  close(fd);
  CHECK(unlink("x") == 0 && unlink("xl") == 0);
}

// A mount that shows other owners: the image and the volumes of a pod with a user namespace.
static void idmapped(void) {
  int ready[2], status;
  char b[64];
  struct stat st;
  CHECK(pipe(ready) == 0 && mkdir("from", 0755) == 0 && mkdir("to", 0755) == 0 && put("from/a", "1") == 0 && chown("from", 5, 6) == 0);
  pid_t pid = fork();
  if (!pid) { if (unshare(CLONE_NEWUSER) == 0) write(ready[1], "x", 1); close(ready[1]); pause(); _exit(0); }
  close(ready[1]);
  CHECK(read(ready[0], b, 1) == 1);
  for (int i = 0; i < 2; i++) {
    snprintf(b, sizeof(b), "/proc/%d/%s", pid, i ? "gid_map" : "uid_map");
    CHECK(put(b, "0 100000 1000") == 0);
  }
  snprintf(b, sizeof(b), "/proc/%d/ns/user", pid);
  struct { uint64_t set, clear, propagation, userns; } attr = {.set = 0x100000 /* MOUNT_ATTR_IDMAP */, .userns = open(b, O_RDONLY)};
  int tree = syscall(428 /* open_tree */, AT_FDCWD, "from", 1 /* OPEN_TREE_CLONE */);
  CHECK(tree >= 0 && syscall(442 /* mount_setattr */, tree, "", AT_EMPTY_PATH, &attr, sizeof(attr)) == 0);
  CHECK(syscall(429 /* move_mount */, tree, "", AT_FDCWD, "to", 4 /* MOVE_MOUNT_F_EMPTY_PATH */) == 0);
  CHECK(stat("to", &st) == 0 && st.st_uid == 100005 && st.st_gid == 100006 && stat("to/a", &st) == 0 && st.st_uid == 100000);
  kill(pid, SIGKILL); waitpid(pid, &status, 0);
  pid = fork();
  if (!pid) _exit(setgroups(0, NULL) || setgid(100006) || setuid(100005) || put("to/f", "2") || mkdir("to/d", 0755) || symlink("f", "to/l") || mkfifo("to/p", 0600));
  CHECK(waitpid(pid, &status, 0) == pid && status == 0);
  static const char *made[] = {"from/f", "from/d", "from/l", "from/p"};
  for (int i = 0; i < 4; i++) CHECK(lstat(made[i], &st) == 0 && st.st_uid == 5 && st.st_gid == 6);
  close(tree); close(attr.userns); close(ready[0]);
  CHECK(umount("to") == 0);
}

static void df(void) {
  struct statfs sf;
  struct stat st;
  drop_caches();
  // du: a file has its blocks also when it is not in memory
  CHECK(stat(access("/usr/sbin/nginx", F_OK) == 0 ? "/usr/sbin/nginx" : "/bin/busybox", &st) == 0 && st.st_blocks * 512 >= st.st_size);
  int fd = open("blocks", O_RDWR | O_CREAT | O_TRUNC, 0644);
  for (int i = 0; i < 64; i++) CHECK(write(fd, "0123456789abcdef", 16) == 16 && lseek(fd, 4080, SEEK_CUR) >= 0);
  drop_caches();
  // tar -S takes a file without blocks for a hole
  CHECK(fstat(fd, &st) == 0 && st.st_size > 63 * 4096 && st.st_blocks * 512 >= st.st_size);
  close(fd); unlink("blocks");
  CHECK(statfs("/", &sf) == 0 && sf.f_blocks > 0 && sf.f_bfree <= sf.f_blocks && sf.f_bsize > 0);
  printf("statfs: %llu MiB, %llu MiB used\n", (unsigned long long)sf.f_blocks * sf.f_bsize >> 20, (unsigned long long)(sf.f_blocks - sf.f_bfree) * sf.f_bsize >> 20);
}

// more data than a pod of this size can keep dirty: the pages go to the host and come back
static void big(void) {
  size_t chunk = 1 << 20, total = (size_t)(getenv("FSTEST_BIG_MB") ? atoi(getenv("FSTEST_BIG_MB")) : 96) << 20;
  uint32_t *b = malloc(chunk);
  int fd = open("big", O_RDWR | O_CREAT | O_TRUNC, 0644);
  CHECK(fd >= 0);
  for (size_t off = 0; off < total; off += chunk) {
    for (size_t i = 0; i < chunk / 4; i++) b[i] = (off + i * 4) * 2654435761u;
    CHECK(write(fd, b, chunk) == (ssize_t)chunk);
  }
  drop_caches();
  for (size_t off = 0; off < total; off += chunk) {
    CHECK(pread(fd, b, chunk, off) == (ssize_t)chunk);
    for (size_t i = 0; i < chunk / 4; i += 61) CHECK(b[i] == (uint32_t)((off + i * 4) * 2654435761u));
  }
  // written in place after it went to the host
  CHECK(pwrite(fd, "again", 5, 12345678) == 5);
  drop_caches();
  char s[8];
  CHECK(pread(fd, s, 5, 12345678) == 5 && !memcmp(s, "again", 5));
  CHECK(pread(fd, b, 4, 12345678 + 6 - (12345678 + 6) % 4 + 4096) == 4);
  close(fd); free(b);
  CHECK(unlink("big") == 0);
}

int main(int argc, char **argv) {
  setvbuf(stdout, NULL, _IOLBF, 0);
  start = time(NULL);
  list = getenv("FSTEST_LIST") != NULL;
  // the image, before anything is changed
  cur = "image";
  for (int i = 1; i < argc; i++) nftw(argv[i], visit, 64, FTW_PHYS);
  printf("image %016llx %ld\n", (unsigned long long)(sum + hash), entries);
  mkdir("/fstest.d", 0755);
  if (chdir("/fstest.d") < 0) { printf("FAIL chdir\n"); return 1; }
  RUN(new_file); RUN(image_file); RUN(truncate_sparse); RUN(links); RUN(rename_open); RUN(dirs);
  RUN(shared_mmap); RUN(exec_file); RUN(signal_and_page); RUN(direct); RUN(notify); RUN(locks); RUN(specials);
  RUN(xattrs); RUN(idmapped); RUN(df); RUN(big);
  unlink("a");
  printf("fstest %s, %d failed\n", fails ? "FAILED" : "done", fails);
  return fails ? 1 : 0;
}
