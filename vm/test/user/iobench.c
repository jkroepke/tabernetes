// SPDX-License-Identifier: MIT
// Disk I/O of a pod, one line per test: "<name> <ms> ms <MiB/s or per call>".
//
//   iobench <directory for its files> <MiB of the large file> [file of the image to read ...]
//
// Static, linux/arm64 (test/setup.sh). test/browser/io.cjs runs it in the page.
#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

static char buf[1 << 20];
static uint64_t seed = 88172645463325252ull;

static double now(void)
{
  struct timespec ts;

  clock_gettime(CLOCK_MONOTONIC, &ts);
  return ts.tv_sec * 1e3 + ts.tv_nsec / 1e6;
}

static uint64_t rnd(void)
{
  seed ^= seed << 13;
  seed ^= seed >> 7;
  seed ^= seed << 17;
  return seed;
}

static void die(const char *what)
{
  printf("FAIL %s: %s\n", what, strerror(errno));
  exit(1);
}

static void mib(const char *name, double t0, double bytes)
{
  double ms = now() - t0;

  printf("%s %.1f ms %.0f MiB/s\n", name, ms, bytes / 1048576 / (ms / 1e3));
  fflush(stdout);
}

static void each(const char *name, double t0, long n)
{
  double ms = now() - t0;

  printf("%s %.1f ms %.1f us each\n", name, ms, ms * 1e3 / n);
  fflush(stdout);
}

/* what a byte of the large file must be: its place and the generation of the write */
static void fill(char *p, size_t len, off_t off, int gen)
{
  for (size_t i = 0; i < len; i += 8) {
    uint64_t v = (uint64_t)(off + i) * 0x9e3779b97f4a7c15ull + gen;

    memcpy(p + i, &v, 8);
  }
}

static void seq_write(const char *path, off_t size, size_t bs, int gen, const char *name)
{
  int fd = open(path, O_WRONLY | O_CREAT | O_TRUNC, 0644);
  double t0 = now();

  if (fd < 0)
    die(path);
  for (off_t off = 0; off < size; off += bs) {
    fill(buf, bs, off, gen);
    if (write(fd, buf, bs) != (ssize_t)bs)
      die("write");
  }
  close(fd);
  mib(name, t0, size);
}

static void seq_read(const char *path, size_t bs, int gen, const char *name)
{
  static char want[1 << 20];
  int fd = open(path, O_RDONLY);
  double t0 = now();
  off_t off = 0;
  ssize_t n;

  if (fd < 0)
    die(path);
  while ((n = read(fd, buf, bs)) > 0) {
    if (gen >= 0 && !(off & ((16 << 20) - 1))) {
      fill(want, bs, off, gen);
      if (memcmp(buf, want, n)) {
        errno = EILSEQ;
        die(name);
      }
    }
    off += n;
  }
  if (n < 0)
    die("read");
  close(fd);
  mib(name, t0, off);
}

int main(int argc, char **argv)
{
  const char *dir = argc > 1 ? argv[1] : "/tmp";
  off_t size = (off_t)(argc > 2 ? atoi(argv[2]) : 128) << 20;
  char sub[512], path[sizeof(sub) + 16]; /* path: a file in sub */
  int fd, i, n;
  double t0;
  off_t off;

  setvbuf(stdout, NULL, _IOLBF, 0);
  /* files of the image: the first read comes from the layer, the second from the page cache */
  for (i = 3; i < argc; i++) {
    snprintf(sub, sizeof(sub), "image-read-cold:%s", strrchr(argv[i], '/') ? strrchr(argv[i], '/') + 1 : argv[i]);
    seq_read(argv[i], 65536, -1, sub);
    seq_read(argv[i], 65536, -1, "image-read-again");
    /* its pages as a program touches them: one fault per 64 KiB */
    fd = open(argv[i], O_RDONLY);
    if (fd >= 0) {
      struct stat st;
      volatile char sum = 0;
      char *m;

      fstat(fd, &st);
      m = mmap(NULL, st.st_size, PROT_READ, MAP_PRIVATE, fd, 0);
      t0 = now();
      for (off = 0, n = 0; off < st.st_size; off += 65536, n++)
        sum += m[off];
      each("image-mmap-touch", t0, n);
      munmap(m, st.st_size);
      close(fd);
    }
  }

  snprintf(path, sizeof(path), "%s/iobench.dat", dir);
  seq_write(path, size, 1 << 20, 1, "write-1M");
  seq_read(path, 1 << 20, 1, "read-1M");
  seq_write(path, size, 4096, 2, "write-4k");
  seq_read(path, 4096, 2, "read-4k");

  /* a database: pages of 8 KiB written in place at random, some with an fsync */
  fd = open(path, O_RDWR);
  if (fd < 0)
    die(path);
  n = 20000;
  t0 = now();
  for (i = 0; i < n; i++) {
    off = rnd() % (size / 8192) * 8192;
    fill(buf, 8192, off, 3);
    if (pwrite(fd, buf, 8192, off) != 8192)
      die("pwrite");
  }
  each("pwrite-8k-random", t0, n);
  t0 = now();
  for (i = 0; i < n; i++) {
    off = rnd() % (size / 8192) * 8192;
    if (pread(fd, buf, 8192, off) != 8192)
      die("pread");
  }
  each("pread-8k-random", t0, n);
  n = 5000;
  t0 = now();
  for (i = 0; i < n; i++) {
    off = rnd() % (size / 8192) * 8192;
    fill(buf, 8192, off, 4);
    if (pwrite(fd, buf, 8192, off) != 8192 || fdatasync(fd))
      die("pwrite+fdatasync");
  }
  each("pwrite-8k-fdatasync", t0, n);
  /* a log: appends of 100 bytes */
  close(fd);
  snprintf(sub, sizeof(sub), "%s/iobench.log", dir);
  fd = open(sub, O_WRONLY | O_CREAT | O_APPEND | O_TRUNC, 0644);
  n = 100000;
  t0 = now();
  for (i = 0; i < n; i++)
    if (write(fd, buf, 100) != 100)
      die("append");
  each("append-100", t0, n);
  close(fd);
  unlink(sub);
  t0 = now();
  sync();
  each("sync", t0, 1);
  seq_read(path, 1 << 20, -1, "read-1M-after-sync");

  /* many small files: what an unpack, a build or a package manager does */
  snprintf(sub, sizeof(sub), "%s/iobench.d", dir);
  mkdir(sub, 0755);
  n = 5000;
  t0 = now();
  for (i = 0; i < n; i++) {
    snprintf(path, sizeof(path), "%s/f%d", sub, i);
    fd = open(path, O_WRONLY | O_CREAT | O_TRUNC, 0644);
    if (fd < 0 || write(fd, buf, 2000 + i % 7000) < 0)
      die("create");
    close(fd);
  }
  each("create-small", t0, n);
  t0 = now();
  for (i = 0; i < n; i++) {
    struct stat st;

    snprintf(path, sizeof(path), "%s/f%d", sub, i);
    if (stat(path, &st))
      die("stat");
  }
  each("stat-small", t0, n);
  t0 = now();
  for (i = 0; i < n; i++) {
    snprintf(path, sizeof(path), "%s/f%d", sub, i);
    fd = open(path, O_RDONLY);
    if (fd < 0 || read(fd, buf, 65536) < 0)
      die("read small");
    close(fd);
  }
  each("read-small", t0, n);
  t0 = now();
  {
    DIR *d = opendir(sub);
    struct dirent *e;
    long k = 0;

    while (d && (e = readdir(d)))
      k++;
    if (d)
      closedir(d);
    each("readdir", t0, k);
  }
  t0 = now();
  for (i = 0; i < n; i++) {
    snprintf(path, sizeof(path), "%s/f%d", sub, i);
    if (unlink(path))
      die("unlink");
  }
  each("unlink-small", t0, n);
  rmdir(sub);
  snprintf(path, sizeof(path), "%s/iobench.dat", dir);
  t0 = now();
  unlink(path);
  each("unlink-large", t0, 1);
  puts("done");
  return 0;
}
