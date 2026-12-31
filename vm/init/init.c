// init is PID 1 of a pod on a tab node (k8s/tabernetes/vm.go). It is plain C
// with one poll loop and no threads: a Go version was 40 times bigger and
// used 3.7 MiB of the RAM of the pod.
//
// The kernel starts it as /init of an initramfs, where it waits for the pod
// (stage0): the page boots the VM of the next pod ahead of time
// (ctab/podworker.ts). The page then sends "go <unix time in ms> <random
// bytes in hex>" on the control line, /dev/hvc1. init sets the clock and
// mixes the bytes into the random numbers. Then it mounts the root file
// system of the pod (tabfs), with the pod as /.tabernetes/config.json, sets
// up eth0 and makes it the root.
//
// The VM is the sandbox of the pod, and init is what containerd and runc are
// for its containers. A pod with one container has the image as its root; a
// pod with more (init containers, sidecars, kubectl debug) has the image of
// each in /.tabernetes/c/<n>, and its processes run there, with /proc, /sys
// and the /dev of the pod. They share the network and the IPC of the pod.
// Each container has a PID namespace of its own, where its entrypoint is
// PID 1, and a mount namespace with the /proc for it. With
// shareProcessNamespace they have the processes of the pod in common, and
// init is PID 1. The volumes of the pod are in /.tabernetes/v/<name>, and
// init binds them into the containers.
// The page puts /etc/hosts and /etc/resolv.conf into each root, as the
// kubelet does.
//
// The page starts and stops the containers with lines on the control line:
//   start <n>          start container n (again, after it exited)
//   kill <n> <signal>  signal the entrypoint of container n (SIGKILL ends
//                      all of its processes)
//   add <n> <path>     add container n from a JSON file (kubectl debug)
//   update <n> <from> <volume>
//                      put the files of the mount <from> into a volume
//   memory <n>         another limit of the RAM, in bytes
// init answers:
//   user <n> <uid> <gid> <gid,...>
//                      before "started <n>": the user and the groups of the
//                      entrypoint
//   started <n>        the entrypoint of container n runs
//   error <n> <msg>    it did not start (before "exit <n> 128")
//   exit <n> <code> [<base64>]
//                      it ended; what it wrote into its termination log
//   oom <n>            before "exit": the kernel killed it for lack of memory
//   log <n> <base64>   output of a container that is not on the console
//   updated <n>        the volume has them, and <from> is unmounted
//   memory <n> [<msg>] the VM may use <n> bytes of RAM now, or why it cannot
//   fail <msg>         the pod cannot run
// The console (/dev/hvc0) is stdout and stderr of the container with "console"
// (the first one), and the messages of the kernel.
//
// kubectl exec and attach come in over the network: the kubelet connects to
// port 60250 and sends one line of JSON (k8s/tabernetes/vmexec.go). After
// that, both sides send frames: one byte type, four bytes big-endian length,
// the payload. The runtime API (vm/api/session.ts) uses the same port,
// also for the main process of a container with "stream": an attach with
// "start" starts it, gets all of its output and holds it up when it is slow.

#define _GNU_SOURCE
#include <arpa/inet.h>
#include <ctype.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <ftw.h>
#include <grp.h>
#include <linux/openat2.h>
#include <net/if.h>
#include <net/route.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <poll.h>
#include <pthread.h>
#include <sched.h>
#include <signal.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/epoll.h>
#include <sys/eventfd.h>
#include <sys/ioctl.h>
#include <sys/mman.h>
#include <sys/mount.h>
#include <sys/prctl.h>
#include <sys/random.h>
#include <sys/resource.h>
#include <sys/sendfile.h>
#include <sys/signalfd.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/statfs.h>
#include <sys/syscall.h>
#include <sys/sysinfo.h>
#include <sys/sysmacros.h>
#include <sys/time.h>
#include <sys/uio.h>
#include <sys/un.h>
#include <sys/utsname.h>
#include <sys/wait.h>
#include <sys/xattr.h>
#include <termios.h>
#include <time.h>
#include <unistd.h>

#define EXEC_PORT 60250

// Set by TABERNETES_INIT_TEST: run as a normal process on the host, for the
// tests in ../test/init.test.mjs. Then init does not mount anything, reads the config from
// the path in that variable and reports on stdout.
static const char *test_config;
static int exec_port = EXEC_PORT;
#define NEW_ROOT "/newroot"
// The source of the root file system: / shows up as "overlay" in df and
// /proc/mounts, like in a container of containerd or Docker.
#define ROOT_TAG "overlay"
// The line to the page: the second terminal of the host (vm/host/podline.ts)
#define CONTROL "/dev/hvc1"
#define DEFAULT_PATH "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"

// frames to the VM
enum { IN_DATA = 0, IN_CLOSE = 1, IN_RESIZE = 2, IN_SIGNAL = 3 };
// frames from the VM
enum { OUT_STDOUT = 1, OUT_STDERR = 2, OUT_EXIT = 3, OUT_ERROR = 4, OUT_STDIN_ACK = 5, OUT_STARTED = 6, OUT_OFFSET = 7 };

#define MAX_FRAME (1 << 20)
// An attach that does not read its output is dropped rather than hold up the
// container. An exec stops reading the output of its command instead.
#define ATTACH_MAX_BUFFER (8 << 20)
#define EXEC_HIGH_WATER (256 << 10)
// what the kubelet keeps of a termination message
#define TERM_LOG_MAX 4096

static int control = -1; // CONTROL

static void report(const char *fmt, ...) {
  if (control < 0) return;
  char buf[8192];
  va_list ap;
  va_start(ap, fmt);
  int n = vsnprintf(buf, sizeof(buf) - 1, fmt, ap);
  va_end(ap);
  if (n < 0) return;
  if (n > (int)sizeof(buf) - 2) n = sizeof(buf) - 2;
  for (int i = 0; i < n; i++)
    if (buf[i] == '\n') buf[i] = ' ';
  buf[n++] = '\n';
  for (int off = 0; off < n;) {
    ssize_t w = write(control, buf + off, n - off);
    if (w < 0 && errno == EINTR) continue;
    if (w <= 0) return;
    off += w;
  }
}

static void *xmalloc(size_t n) {
  void *p = malloc(n ? n : 1);
  if (!p) {
    report("fail out of memory");
    for (;;) pause();
  }
  return p;
}

static void *xrealloc(void *p, size_t n) {
  p = realloc(p, n ? n : 1);
  if (!p) {
    report("fail out of memory");
    for (;;) pause();
  }
  return p;
}

static char *xstrdup(const char *s) {
  size_t n = strlen(s) + 1;
  return memcpy(xmalloc(n), s, n);
}

static int64_t now_ms(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return (int64_t)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

// errtext is the text of an errno as Go prints it: in lower case.
static const char *errtext(int e) {
  static char buf[128];
  snprintf(buf, sizeof(buf), "%s", strerror(e));
  if (buf[0]) buf[0] = tolower((unsigned char)buf[0]);
  return buf;
}

// ---- growing buffers and string lists ----

typedef struct {
  char *b;
  size_t len, cap;
} buf_t;

static void buf_add(buf_t *b, const void *p, size_t n) {
  if (b->len + n > b->cap) {
    size_t c = b->cap ? b->cap : 4096;
    while (c < b->len + n) c *= 2;
    b->b = xrealloc(b->b, c);
    b->cap = c;
  }
  memcpy(b->b + b->len, p, n);
  b->len += n;
}

static void buf_drop(buf_t *b, size_t n) {
  memmove(b->b, b->b + n, b->len - n);
  b->len -= n;
}

static void buf_free(buf_t *b) {
  free(b->b);
  b->b = NULL;
  b->len = b->cap = 0;
}

typedef struct {
  char **v; // NULL terminated
  int n, cap;
} strv_t;

static void strv_add(strv_t *s, char *str) {
  if (s->n + 2 > s->cap) {
    s->cap = s->cap ? s->cap * 2 : 8;
    s->v = xrealloc(s->v, s->cap * sizeof(char *));
  }
  s->v[s->n++] = str;
  s->v[s->n] = NULL;
}

// ---- JSON: just what config.json and the exec request need ----

typedef struct {
  const char *p, *end;
  int err;
} json_t;

static void js_ws(json_t *j) {
  while (j->p < j->end && (*j->p == ' ' || *j->p == '\t' || *j->p == '\n' || *j->p == '\r')) j->p++;
}

static int js_eat(json_t *j, char c) {
  js_ws(j);
  if (j->p < j->end && *j->p == c) {
    j->p++;
    return 1;
  }
  return 0;
}

static void put_utf8(buf_t *b, uint32_t c) {
  char u[4];
  int n;
  if (c < 0x80) u[0] = c, n = 1;
  else if (c < 0x800) u[0] = 0xc0 | c >> 6, u[1] = 0x80 | (c & 0x3f), n = 2;
  else if (c < 0x10000) u[0] = 0xe0 | c >> 12, u[1] = 0x80 | ((c >> 6) & 0x3f), u[2] = 0x80 | (c & 0x3f), n = 3;
  else u[0] = 0xf0 | c >> 18, u[1] = 0x80 | ((c >> 12) & 0x3f), u[2] = 0x80 | ((c >> 6) & 0x3f), u[3] = 0x80 | (c & 0x3f), n = 4;
  buf_add(b, u, n);
}

static int hex4(const char *p, uint32_t *v) {
  *v = 0;
  for (int i = 0; i < 4; i++) {
    int c = p[i], d;
    if (c >= '0' && c <= '9') d = c - '0';
    else if (c >= 'a' && c <= 'f') d = c - 'a' + 10;
    else if (c >= 'A' && c <= 'F') d = c - 'A' + 10;
    else return 0;
    *v = *v << 4 | d;
  }
  return 1;
}

// js_string returns a new string, or NULL on an error.
static char *js_string(json_t *j) {
  if (!js_eat(j, '"')) {
    j->err = 1;
    return NULL;
  }
  buf_t b = {0};
  while (j->p < j->end && *j->p != '"') {
    char c = *j->p++;
    if (c != '\\') {
      buf_add(&b, &c, 1);
      continue;
    }
    if (j->p >= j->end) break;
    c = *j->p++;
    switch (c) {
    case 'n': buf_add(&b, "\n", 1); break;
    case 't': buf_add(&b, "\t", 1); break;
    case 'r': buf_add(&b, "\r", 1); break;
    case 'b': buf_add(&b, "\b", 1); break;
    case 'f': buf_add(&b, "\f", 1); break;
    case 'u': {
      uint32_t u;
      if (j->end - j->p < 4 || !hex4(j->p, &u)) goto bad;
      j->p += 4;
      if (u >= 0xd800 && u < 0xdc00 && j->end - j->p >= 6 && j->p[0] == '\\' && j->p[1] == 'u') {
        uint32_t lo;
        if (hex4(j->p + 2, &lo) && lo >= 0xdc00 && lo < 0xe000) {
          u = 0x10000 + ((u - 0xd800) << 10) + (lo - 0xdc00);
          j->p += 6;
        }
      }
      put_utf8(&b, u);
      break;
    }
    default: buf_add(&b, &c, 1); // \" \\ \/
    }
  }
  if (j->p >= j->end) goto bad;
  j->p++;
  buf_add(&b, "", 1);
  return b.b;
bad:
  free(b.b);
  j->err = 1;
  return NULL;
}

static void js_skip(json_t *j);

static int js_bool(json_t *j) {
  js_ws(j);
  if (j->end - j->p >= 4 && !memcmp(j->p, "true", 4)) {
    j->p += 4;
    return 1;
  }
  if (j->end - j->p >= 5 && !memcmp(j->p, "false", 5)) {
    j->p += 5;
    return 0;
  }
  js_skip(j);
  return 0;
}

static long js_number(json_t *j) {
  js_ws(j);
  char *e;
  long v = strtol(j->p, &e, 10);
  if (e == j->p) j->err = 1;
  j->p = e;
  while (j->p < j->end && strchr("0123456789.eE+-", *j->p)) j->p++;
  return v;
}

// js_strings reads an array of strings; null is an empty one.
static void js_strings(json_t *j, strv_t *out) {
  js_ws(j);
  if (j->end - j->p >= 4 && !memcmp(j->p, "null", 4)) {
    j->p += 4;
    return;
  }
  if (!js_eat(j, '[')) {
    j->err = 1;
    return;
  }
  if (js_eat(j, ']')) return;
  do {
    char *s = js_string(j);
    if (!s) return;
    strv_add(out, s);
  } while (js_eat(j, ','));
  if (!js_eat(j, ']')) j->err = 1;
}

static void js_skip(json_t *j) {
  js_ws(j);
  if (j->p >= j->end) {
    j->err = 1;
    return;
  }
  char c = *j->p;
  if (c == '"') {
    free(js_string(j));
  } else if (c == '[' || c == '{') {
    char close = c == '[' ? ']' : '}';
    j->p++;
    if (js_eat(j, close)) return;
    do {
      if (c == '{') {
        free(js_string(j));
        if (!js_eat(j, ':')) j->err = 1;
      }
      js_skip(j);
    } while (!j->err && js_eat(j, ','));
    if (!js_eat(j, close)) j->err = 1;
  } else {
    while (j->p < j->end && !strchr(",]} \t\r\n", *j->p)) j->p++;
  }
}

// js_object calls field for every key of an object.
static int js_object(json_t *j, void (*field)(json_t *, const char *, void *), void *arg) {
  if (!js_eat(j, '{')) return -1;
  if (js_eat(j, '}')) return 0;
  do {
    char *k = js_string(j);
    if (!k || !js_eat(j, ':')) {
      free(k);
      return -1;
    }
    field(j, k, arg);
    free(k);
  } while (!j->err && js_eat(j, ','));
  if (j->err || !js_eat(j, '}')) return -1;
  return 0;
}

static char *read_file(const char *path, size_t *len) {
  int fd = open(path, O_RDONLY | O_CLOEXEC);
  if (fd < 0) return NULL;
  buf_t b = {0};
  char tmp[8192];
  for (;;) {
    ssize_t n = read(fd, tmp, sizeof(tmp));
    if (n < 0 && errno == EINTR) continue;
    if (n <= 0) break;
    buf_add(&b, tmp, n);
  }
  close(fd);
  buf_add(&b, "", 1);
  if (len) *len = b.len - 1;
  return b.b;
}

static char err_msg[1024]; // the error of the last failed step

static int fail(const char *fmt, ...) {
  va_list ap;
  va_start(ap, fmt);
  vsnprintf(err_msg, sizeof(err_msg), fmt, ap);
  va_end(ap);
  return -1;
}

static const char *env_get(strv_t *env, const char *key) {
  size_t k = strlen(key);
  for (int i = env->n - 1; i >= 0; i--)
    if (!strncmp(env->v[i], key, k) && env->v[i][k] == '=') return env->v[i] + k + 1;
  return NULL;
}

static void env_default(strv_t *env, const char *key, const char *value) {
  if (env_get(env, key)) return;
  char *s = xmalloc(strlen(key) + strlen(value) + 2);
  sprintf(s, "%s=%s", key, value);
  strv_add(env, s);
}

// look_path finds name in the PATH of the container, not of init. It
// returns a new string, or NULL with err_msg set.
static char *look_path(const char *name, const char *path) {
  if (strchr(name, '/')) return xstrdup(name);
  const char *p = path ? path : "";
  for (;;) {
    const char *e = strchr(p, ':');
    size_t n = e ? (size_t)(e - p) : strlen(p);
    char *full = xmalloc(n + strlen(name) + 3);
    if (n == 0) sprintf(full, "%s", name);
    else sprintf(full, "%.*s/%s", (int)n, p, name);
    struct stat st;
    if (stat(full, &st) == 0 && !S_ISDIR(st.st_mode) && (st.st_mode & 0111)) return full;
    free(full);
    if (!e) break;
    p = e + 1;
  }
  fail("exec: \"%s\": executable file not found in $PATH", name);
  return NULL;
}

// The user of the container: uid, uid:gid, name or name:group, as runc
// resolves them with /etc/passwd and /etc/group of the image.
#define MAX_GROUPS 64
typedef struct {
  int set;
  uid_t uid;
  gid_t gid;
  char *home;
  gid_t groups[MAX_GROUPS]; // the own one, those of /etc/group and more, as containerd adds them
  int ngroups;
} cred_t;

// db_find returns the fields of the first line of a passwd or group file
// whose first or third field is key, in a static buffer.
static int db_find(const char *path, const char *key, int by_name_only, char *fields[7]) {
  static char *data;
  free(data);
  data = read_file(path, NULL);
  if (!data) return 0;
  for (char *line = data; line && *line;) {
    char *next = strchr(line, '\n');
    if (next) *next++ = 0;
    if (*line && *line != '#') {
      int n = 0;
      for (char *f = line; n < 7;) {
        fields[n++] = f;
        f = strchr(f, ':');
        if (!f) break;
        *f++ = 0;
      }
      for (int i = n; i < 7; i++) fields[i] = NULL;
      if (n >= 3 && (!strcmp(fields[0], key) || (!by_name_only && !strcmp(fields[2], key)))) return n;
    }
    line = next;
  }
  return 0;
}

static void add_group(cred_t *cred, gid_t gid) {
  for (int i = 0; i < cred->ngroups; i++)
    if (cred->groups[i] == gid) return;
  if (cred->ngroups < MAX_GROUPS) cred->groups[cred->ngroups++] = gid;
}

// find_groups adds the groups of /etc/group that have the user as a member.
static void find_groups(cred_t *cred, const char *user) {
  char *data = read_file("/etc/group", NULL), *save;
  for (char *line = data ? strtok_r(data, "\n", &save) : NULL; line; line = strtok_r(NULL, "\n", &save)) {
    char *id = strchr(line, ':');
    id = id ? strchr(id + 1, ':') : NULL;
    char *members = id ? strchr(id + 1, ':') : NULL, *m;
    if (!members) continue;
    *members++ = 0;
    while ((m = strsep(&members, ",")))
      if (!strcmp(m, user)) {
        add_group(cred, atol(id + 1));
        break;
      }
  }
  free(data);
}

static int is_number(const char *s) {
  if (!*s) return 0;
  for (; *s; s++)
    if (!isdigit((unsigned char)*s)) return 0;
  return 1;
}

static int lookup_user(const char *spec, int strict, cred_t *cred) {
  memset(cred, 0, sizeof(*cred));
  if (!spec || !*spec) {
    cred->home = "/root";
    // the tests on the host have no rights to change the user
    if (test_config) return 0;
    spec = "0";
  }
  char *u = xstrdup(spec), *g = strchr(u, ':');
  if (g) *g++ = 0;
  long uid = -1, gid = -1;
  char *home = "/", *name = NULL;
  if (is_number(u)) uid = atol(u);
  char *f[7];
  if (db_find("/etc/passwd", u, 0, f) >= 6) {
    uid = atol(f[2]);
    gid = atol(f[3]);
    home = xstrdup(f[5]);
    name = xstrdup(f[0]);
  }
  if (uid < 0) return fail("unable to find user %s: no matching entries in passwd file", u);
  if (g) {
    gid = is_number(g) ? atol(g) : -1;
    if (db_find("/etc/group", g, 1, f) >= 3) gid = atol(f[2]);
    if (gid < 0) return fail("unable to find group %s: no matching entries in group file", g);
  }
  if (gid < 0) gid = 0;
  if (uid == 0 && !strcmp(home, "/")) home = "/root";
  cred->set = 1;
  cred->uid = uid;
  cred->gid = gid;
  cred->home = home;
  add_group(cred, gid);
  if (name && !strict) find_groups(cred, name);
  return 0;
}

// restrict_caps drops what the container may not have, as runc does. After
// it, no program gets the capability back, as root or by its file.
static void restrict_caps(long caps) {
  for (int i = 0; caps != -1 && i < 63; i++)
    if (!(caps >> i & 1) && prctl(PR_CAPBSET_DROP, i, 0, 0, 0) < 0) break; // the kernel has no more
}

// own_stdio gives the user of the container its stdin, stdout and stderr, as
// runc does: images link their log files to /dev/stderr, and a program that is
// not root may open it again only if it owns it.
static void own_stdio(uid_t uid) {
  for (int i = 0; i < 3; i++) {
    struct stat st;
    if (fstat(i, &st) == 0 && st.st_uid != uid && !(S_ISCHR(st.st_mode) && st.st_rdev == makedev(1, 3))) (void)!fchown(i, uid, st.st_gid);
  }
}

// ---- processes ----

typedef struct proc {
  pid_t pid;
  int done, code; // code: as a shell reports it
  int stdin_fd;   // -1 without stdin; the pty master with a tty
  int pty;        // the master, -1 without a tty
  int out[2];     // the read ends of stdout and stderr, or the pty; -1 closed
  int out_type[2];
  int nout;
  int64_t drain_until; // after the exit: how long to wait for the output
} proc_t;

static int exit_code(int status) {
  if (WIFSIGNALED(status)) return 128 + WTERMSIG(status);
  return WEXITSTATUS(status);
}

static void set_size(int fd, int rows, int cols) {
  if (fd < 0 || rows <= 0 || cols <= 0) return;
  struct winsize ws = {.ws_row = rows, .ws_col = cols};
  ioctl(fd, TIOCSWINSZ, &ws);
}

// open_pty opens a pair of the devpts instance of the container.
static int open_pty(int rows, int cols, int *master, int *slave) {
  int m = open("/dev/ptmx", O_RDWR | O_NOCTTY | O_CLOEXEC);
  if (m < 0) return fail("open pty: %s", errtext(errno));
  int unlock = 0;
  unsigned n;
  char name[32];
  if (ioctl(m, TIOCSPTLCK, &unlock) < 0 || ioctl(m, TIOCGPTN, &n) < 0) {
    int e = errno;
    close(m);
    return fail("open pty: %s", errtext(e));
  }
  snprintf(name, sizeof(name), "/dev/pts/%u", n);
  int s = open(name, O_RDWR | O_NOCTTY | O_CLOEXEC);
  if (s < 0) {
    int e = errno;
    close(m);
    return fail("open pty: %s", errtext(e));
  }
  set_size(m, rows, cols);
  *master = m;
  *slave = s;
  return 0;
}

static void nonblock(int fd) {
  fcntl(fd, F_SETFL, fcntl(fd, F_GETFL) | O_NONBLOCK);
}

// ---- the pod and its containers ----

// A volume of the pod in a container: the page puts the files of the
// volume into /.tabernetes/v/<name> of the root file system of the pod, and
// init binds them to the mount path of the container (src is that directory,
// or a subPath in it).
typedef struct {
  char *src, *dst;
  int ro;
} mount_t;

// A container of the pod. The page writes them into config.json, or one in
// a file of its own for one that comes later (kubectl debug).
typedef struct {
  char *name;
  char *root; // its root file system: "/" (a pod with one container) or /.tabernetes/c/<n>
  strv_t args, env;
  char *cwd, *user;
  int stdin_, stdin_once, tty;
  int console; // its output is the console, else "log" lines on CONTROL
  int stream; // its output goes only to the session that started it, which it waits for
  mount_t *mounts;
  int nmounts;
  int target; // kubectl debug --target: use the processes of this container, or -1
  strv_t groups; // more groups of its processes, by number
  long caps; // the capabilities that they can have at most, a bit each; -1: all
  int no_new_privs, read_only; // read_only: the root file system
  int strict_groups;           // the groups of /etc/group do not count
  char *termination_log; // a file in the container, whose content comes with the exit
  // while it runs
  uint64_t written; // bytes of output of this run
  int prepared; // its mounts are there
  int pidns, mntns; // its namespaces, or -1: the ones of init
  proc_t proc;
  int started, exited, code, oom, stdin_closed, reported;
  int64_t exit_at;
  uint64_t cpu_ms; // of the ended programs of kubectl exec and probes in this run
  uint64_t disk;   // the files in its file system before it started
} ctr_t;

static ctr_t **ctrs;
static int nctrs;

typedef struct {
  char *path, *options;
} tmpfs_t;

// A file system of the host beside the root (the wasm kernel, tabfs): the
// image of a container of a pod with several, or a persistent volume.
typedef struct {
  char *path, *options;
} fs_t;

// the pod, from config.json
typedef struct {
  char *hostname, *ip, *gateway;
  strv_t start; // the containers that start at once, by index
  strv_t sysctls; // name=value
  int64_t memory; // the limit of the RAM, when it is not the one of the boot
  tmpfs_t *tmpfs; // emptyDir volumes in memory
  int ntmpfs;
  fs_t *fs;
  int nfs;
  int share_pid; // shareProcessNamespace: no PID namespaces
} pod_t;

static pod_t pod;

static void mount_field(json_t *j, const char *k, void *arg) {
  mount_t *m = arg;
  if (!strcmp(k, "src")) m->src = js_string(j);
  else if (!strcmp(k, "dst")) m->dst = js_string(j);
  else if (!strcmp(k, "ro")) m->ro = js_bool(j);
  else js_skip(j);
}

// js_array calls item for every element of an array; null is an empty one.
static void js_array(json_t *j, void (*item)(json_t *, void *), void *arg) {
  js_ws(j);
  if (j->end - j->p >= 4 && !memcmp(j->p, "null", 4)) {
    j->p += 4;
    return;
  }
  if (!js_eat(j, '[')) {
    j->err = 1;
    return;
  }
  if (js_eat(j, ']')) return;
  do item(j, arg);
  while (!j->err && js_eat(j, ','));
  if (!js_eat(j, ']')) j->err = 1;
}

static void mount_item(json_t *j, void *arg) {
  ctr_t *c = arg;
  c->mounts = xrealloc(c->mounts, (c->nmounts + 1) * sizeof(mount_t));
  mount_t *m = &c->mounts[c->nmounts++];
  memset(m, 0, sizeof(*m));
  if (js_object(j, mount_field, m) < 0 || !m->src || !m->dst) j->err = 1;
}

static void ctr_field(json_t *j, const char *k, void *arg) {
  ctr_t *c = arg;
  if (!strcmp(k, "name")) c->name = js_string(j);
  else if (!strcmp(k, "root")) c->root = js_string(j);
  else if (!strcmp(k, "args")) js_strings(j, &c->args);
  else if (!strcmp(k, "env")) js_strings(j, &c->env);
  else if (!strcmp(k, "cwd")) c->cwd = js_string(j);
  else if (!strcmp(k, "user")) c->user = js_string(j);
  else if (!strcmp(k, "stdin")) c->stdin_ = js_bool(j);
  else if (!strcmp(k, "stdinOnce")) c->stdin_once = js_bool(j);
  else if (!strcmp(k, "tty")) c->tty = js_bool(j);
  else if (!strcmp(k, "console")) c->console = js_bool(j);
  else if (!strcmp(k, "target")) c->target = js_number(j);
  else if (!strcmp(k, "stream")) c->stream = js_bool(j);
  else if (!strcmp(k, "groups")) js_strings(j, &c->groups);
  else if (!strcmp(k, "caps")) c->caps = js_number(j);
  else if (!strcmp(k, "strictGroups")) c->strict_groups = js_bool(j);
  else if (!strcmp(k, "noNewPrivs")) c->no_new_privs = js_bool(j);
  else if (!strcmp(k, "readOnly")) c->read_only = js_bool(j);
  else if (!strcmp(k, "terminationLog")) c->termination_log = js_string(j);
  else if (!strcmp(k, "mounts")) js_array(j, mount_item, c);
  else js_skip(j);
}

static ctr_t *ctr_new(void) {
  ctr_t *c = xmalloc(sizeof(*c));
  memset(c, 0, sizeof(*c));
  c->target = c->pidns = c->mntns = -1;
  c->caps = -1;
  c->proc.stdin_fd = c->proc.pty = c->proc.out[0] = c->proc.out[1] = -1;
  return c;
}

static void ctr_add(ctr_t *c) {
  if (!c->root || !*c->root) c->root = "/";
  ctrs = xrealloc(ctrs, (nctrs + 1) * sizeof(*ctrs));
  ctrs[nctrs++] = c;
}

static void ctr_item(json_t *j, void *arg) {
  (void)arg;
  ctr_t *c = ctr_new();
  if (js_object(j, ctr_field, c) < 0) j->err = 1;
  else ctr_add(c);
}

static void tmpfs_field(json_t *j, const char *k, void *arg) {
  tmpfs_t *t = arg;
  if (!strcmp(k, "path")) t->path = js_string(j);
  else if (!strcmp(k, "options")) t->options = js_string(j);
  else js_skip(j);
}

static void tmpfs_item(json_t *j, void *arg) {
  pod_t *p = arg;
  p->tmpfs = xrealloc(p->tmpfs, (p->ntmpfs + 1) * sizeof(tmpfs_t));
  tmpfs_t *t = &p->tmpfs[p->ntmpfs++];
  memset(t, 0, sizeof(*t));
  if (js_object(j, tmpfs_field, t) < 0 || !t->path) j->err = 1;
}

static void fs_field(json_t *j, const char *k, void *arg) {
  fs_t *f = arg;
  if (!strcmp(k, "path")) f->path = js_string(j);
  else if (!strcmp(k, "options")) f->options = js_string(j);
  else js_skip(j);
}

static void fs_item(json_t *j, void *arg) {
  pod_t *p = arg;
  p->fs = xrealloc(p->fs, (p->nfs + 1) * sizeof(fs_t));
  fs_t *f = &p->fs[p->nfs++];
  memset(f, 0, sizeof(*f));
  if (js_object(j, fs_field, f) < 0 || !f->path || !f->options) j->err = 1;
}

static void pod_field(json_t *j, const char *k, void *arg) {
  pod_t *p = arg;
  if (!strcmp(k, "hostname")) p->hostname = js_string(j);
  else if (!strcmp(k, "ip")) p->ip = js_string(j);
  else if (!strcmp(k, "gateway")) p->gateway = js_string(j);
  else if (!strcmp(k, "containers")) js_array(j, ctr_item, NULL);
  else if (!strcmp(k, "start")) js_strings(j, &p->start);
  else if (!strcmp(k, "sysctls")) js_strings(j, &p->sysctls);
  else if (!strcmp(k, "memory")) p->memory = js_number(j);
  else if (!strcmp(k, "tmpfs")) js_array(j, tmpfs_item, p);
  else if (!strcmp(k, "fs")) js_array(j, fs_item, p);
  else if (!strcmp(k, "sharePID")) p->share_pid = js_bool(j);
  else js_skip(j);
}

static int load_config(const char *path) {
  size_t n;
  char *s = read_file(path, &n);
  if (!s) return fail("open %s: %s", path, errtext(errno));
  json_t j = {s, s + n, 0};
  int rc = js_object(&j, pod_field, &pod);
  free(s);
  if (rc < 0) return fail("config.json: invalid JSON");
  return 0;
}

// load_container adds the container i in the file path (kubectl debug). One
// before it may still pull its image, or never get it.
static int load_container(int i, const char *path) {
  size_t n;
  char *s = read_file(path, &n);
  if (!s) return fail("open %s: %s", path, errtext(errno));
  json_t j = {s, s + n, 0};
  ctr_t *c = ctr_new();
  int rc = js_object(&j, ctr_field, c);
  free(s);
  if (rc < 0) return fail("%s: invalid JSON", path);
  while (nctrs <= i) ctr_add(ctr_new());
  if (!c->root || !*c->root) c->root = "/";
  free(ctrs[i]);
  ctrs[i] = c;
  return 0;
}

static int is_root(const ctr_t *c) { return !strcmp(c->root, "/"); }

// ---- namespaces ----

// The tests on the host have no rights to make namespaces.
static int isolated(void) { return !test_config && !pod.share_pid; }

static int own_pidns = -1; // of init

// ctr_running: the entrypoint of c runs, so its PID namespace takes processes.
static int ctr_running(const ctr_t *c) { return c->started && !c->exited && !c->proc.done; }

// pidns_enter puts the next child of init into a PID namespace: the one of c
// for kubectl exec, the one of the target of kubectl debug, or a new one, where
// the child is PID 1. init itself stays where it is.
static int pidns_enter(ctr_t *c, int exec) {
  if (!isolated()) return 0;
  if (own_pidns < 0 && (own_pidns = open("/proc/self/ns/pid", O_RDONLY | O_CLOEXEC)) < 0) return fail("open /proc/self/ns/pid: %s", errtext(errno));
  int ns = c->pidns;
  if (!exec && c->target >= 0) {
    if (c->target >= nctrs || !ctr_running(ctrs[c->target])) return fail("target container is not running");
    ns = ctrs[c->target]->pidns;
  }
  int rc = exec || c->target >= 0 ? setns(ns, CLONE_NEWPID) : unshare(CLONE_NEWPID);
  return rc < 0 ? fail("PID namespace: %s", errtext(errno)) : 0;
}

static void pidns_leave(void) {
  if (isolated()) (void)setns(own_pidns, CLONE_NEWPID);
}

// ctr_kill signals the container c as containerd does: its entrypoint gets the
// signal, and as PID 1 it ignores what it has no handler for. SIGKILL ends the
// PID namespace with it. Without one, the signal goes to its process group.
static void ctr_kill(ctr_t *c, int sig) {
  if (ctr_running(c)) kill(isolated() && c->target < 0 ? c->proc.pid : -c->proc.pid, sig);
}

// mntns_enter puts the child into the root of c. The entrypoint makes a mount
// namespace from the one of init, with the root of the container as / and a
// /proc of its PID namespace; kubectl exec joins that one. Returns an errno.
static int mntns_enter(ctr_t *c, int exec) {
  if (test_config) return !is_root(c) && (chroot(c->root) < 0 || chdir("/") < 0) ? errno : 0;
  if (exec) return setns(c->mntns, CLONE_NEWNS) < 0 || chdir("/") < 0 ? errno : 0;
  if (unshare(CLONE_NEWNS) < 0) return errno;
  if (!is_root(c) && (chdir(c->root) < 0 || mount(".", "/", NULL, MS_MOVE, NULL) < 0 || chroot(".") < 0 || chdir("/") < 0)) return errno;
  if (isolated() && (umount2("/proc", MNT_DETACH) < 0 || mount("proc", "/proc", "proc", 0, NULL) < 0)) return errno;
  // only here: init still makes mount points for other containers
  if (c->read_only && mount(NULL, "/", NULL, MS_REMOUNT | MS_BIND | MS_RDONLY, NULL) < 0) return errno;
  return 0;
}

// ns_open keeps the namespaces of c, whose entrypoint is pid, for kubectl exec.
static void ns_open(ctr_t *c, pid_t pid) {
  char path[64];
  snprintf(path, sizeof(path), "/proc/%d/ns/pid", pid);
  c->pidns = open(path, O_RDONLY | O_CLOEXEC);
  snprintf(path, sizeof(path), "/proc/%d/ns/mnt", pid);
  c->mntns = open(path, O_RDONLY | O_CLOEXEC);
}

static void ns_close(ctr_t *c) {
  if (c->pidns >= 0) close(c->pidns);
  if (c->mntns >= 0) close(c->mntns);
  c->pidns = c->mntns = -1;
}

static char identity[1024]; // "uid gid group,group,..." of the last program that proc_start started, or ""

// tell_identity writes it for the parent, in front of an error of the exec.
static void tell_identity(int fd, const cred_t *cred) {
  char s[sizeof(identity)];
  int n = snprintf(s, sizeof(s), "\1%u %u ", cred->uid, cred->gid);
  for (int i = 0; i < cred->ngroups; i++) n += snprintf(s + n, sizeof(s) - n, i ? ",%u" : "%u", cred->groups[i]);
  (void)!write(fd, s, n + 1);
}

// proc_start starts argv in the container c: as its entrypoint, or beside it
// (exec), in its namespaces and root, as its user, in its working directory,
// in a session of its own, with a tty or with pipes. The child looks up the
// user and the program itself, in the root of the container: absolute symlinks
// of the image point into it there.
static int proc_start(proc_t *p, ctr_t *c, char **argv, int exec, int tty, int with_stdin, int rows, int cols) {
  memset(p, 0, sizeof(*p));
  p->stdin_fd = p->pty = p->out[0] = p->out[1] = -1;
  int child[3] = {-1, -1, -1};
  int extra[3] = {-1, -1, -1}; // the ends of the child, closed after the start
  if (tty) {
    int m = -1, s = -1;
    if (open_pty(rows, cols, &m, &s) < 0) goto fail;
    child[0] = child[1] = child[2] = s;
    extra[0] = s;
    p->pty = m;
    if (with_stdin) p->stdin_fd = m;
    p->out[0] = m;
    p->out_type[0] = OUT_STDOUT;
    p->nout = 1;
  } else {
    int fds[2];
    if (with_stdin) {
      if (pipe2(fds, O_CLOEXEC) < 0) goto fail_errno;
      child[0] = extra[0] = fds[0];
      p->stdin_fd = fds[1];
    } else {
      child[0] = extra[0] = open("/dev/null", O_RDONLY | O_CLOEXEC);
    }
    for (int i = 0; i < 2; i++) {
      if (pipe2(fds, O_CLOEXEC) < 0) goto fail_errno;
      child[i + 1] = extra[i + 1] = fds[1];
      p->out[i] = fds[0];
      p->out_type[i] = i ? OUT_STDERR : OUT_STDOUT;
    }
    p->nout = 2;
  }
  int errp[2];
  if (pipe2(errp, O_CLOEXEC) < 0) goto fail_errno;
  pid_t pid = pidns_enter(c, exec) < 0 ? -2 : fork();
  int fork_errno = errno;
  if (pid != 0) pidns_leave();
  if (pid < 0) {
    close(errp[0]);
    close(errp[1]);
    if (pid == -2) goto fail;
    errno = fork_errno;
    goto fail_errno;
  }
  if (pid == 0) {
    sigset_t all;
    sigemptyset(&all);
    sigprocmask(SIG_SETMASK, &all, NULL);
    signal(SIGPIPE, SIG_DFL); // ignored signals stay ignored over exec: `yes | head` must end
    setsid();
    // in the tests on the host, init is not PID 1: its children must not
    // outlive it
    if (test_config) prctl(PR_SET_PDEATHSIG, SIGKILL);
    err_msg[0] = 0;
    int e = 0;
    // move the ends of the child out of the way of 0-2 first
    int fd[3];
    for (int i = 0; i < 3; i++) fd[i] = fcntl(child[i], F_DUPFD_CLOEXEC, 10);
    for (int i = 0; i < 3; i++)
      if (dup2(fd[i], i) < 0) e = errno;
    if (!e && tty && ioctl(0, TIOCSCTTY, 1) < 0) e = errno;
    if (!e) e = mntns_enter(c, exec);
    cred_t cred = {0};
    strv_t env = {0};
    char *path = NULL;
    if (!e && lookup_user(c->user, c->strict_groups, &cred) == 0) {
      for (int i = 0; i < c->env.n; i++) strv_add(&env, c->env.v[i]);
      env_default(&env, "PATH", DEFAULT_PATH);
      if (pod.hostname && *pod.hostname) env_default(&env, "HOSTNAME", pod.hostname);
      env_default(&env, "HOME", cred.home);
      if (tty) env_default(&env, "TERM", "xterm"); // as containerd does
      path = look_path(argv[0], env_get(&env, "PATH"));
    }
    if (path) {
      const char *dir = c->cwd && *c->cwd ? c->cwd : "/";
      if (cred.set) own_stdio(cred.uid);
      for (int i = 0; i < c->groups.n; i++) add_group(&cred, atol(c->groups.v[i]));
      // As runc: enter the directory as root, because it may be closed to the user (a home with
      // 0700 and another runAsUser), and again as the user only where root may not.
      int dir_err = chdir(dir) < 0 ? errno : 0, again = dir_err == EACCES || dir_err == EPERM;
      restrict_caps(c->caps);
      if (c->no_new_privs) prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0);
      if (cred.set && (setgroups(cred.ngroups, cred.groups) < 0 || setgid(cred.gid) < 0 || setuid(cred.uid) < 0)) {
        fail("%s", errtext(errno));
      } else if (dir_err && (!again || chdir(dir) < 0)) {
        fail("chdir to cwd (\"%s\") set in config.json failed: %s", dir, errtext(again ? errno : dir_err));
      } else {
        if (cred.set) tell_identity(errp[1], &cred);
        execve(path, argv, env.v);
        fail("exec: \"%s\": %s", argv[0], errtext(errno));
      }
    } else if (e) {
      fail("%s", errtext(e));
    }
    (void)!write(errp[1], err_msg, strlen(err_msg) + 1);
    _exit(127);
  }
  close(errp[1]);
  char said[sizeof(identity) + sizeof(err_msg)];
  size_t n = 0;
  for (ssize_t r; n < sizeof(said) - 1 && ((r = read(errp[0], said + n, sizeof(said) - 1 - n)) > 0 || (r < 0 && errno == EINTR));)
    if (r > 0) n += r;
  said[n] = 0;
  close(errp[0]);
  for (int i = 0; i < 3; i++)
    if (extra[i] >= 0) close(extra[i]);
  const char *err = said;
  identity[0] = 0;
  if (said[0] == 1) {
    strcpy(identity, said + 1);
    err += strlen(said) + 1;
  }
  if (err < said + n) {
    snprintf(err_msg, sizeof(err_msg), "%.*s", (int)sizeof(err_msg) - 1, err);
    // the child is gone: the reaper ignores the pid
    if (p->pty >= 0) close(p->pty);
    else {
      if (p->stdin_fd >= 0) close(p->stdin_fd);
      for (int i = 0; i < p->nout; i++) close(p->out[i]);
    }
    return -1;
  }
  p->pid = pid;
  if (!exec && !test_config) ns_open(c, pid);
  if (p->stdin_fd >= 0) nonblock(p->stdin_fd);
  for (int i = 0; i < p->nout; i++) nonblock(p->out[i]);
  return 0;
fail_errno:
  fail("%s", errtext(errno));
fail:
  for (int i = 0; i < 3; i++)
    if (extra[i] >= 0) close(extra[i]);
  if (p->pty >= 0) close(p->pty);
  else {
    if (p->stdin_fd >= 0) close(p->stdin_fd);
    for (int i = 0; i < 2; i++)
      if (p->out[i] >= 0) close(p->out[i]);
  }
  return -1;
}

// mkdir_p makes dir and its parents.
static void mkdir_p(const char *dir) {
  char p[4096];
  snprintf(p, sizeof(p), "%s", dir);
  for (char *s = p + 1; *s; s++) {
    if (*s != '/') continue;
    *s = 0;
    mkdir(p, 0755);
    *s = '/';
  }
  mkdir(p, 0755);
}

// open_source opens what a mount shows. As with the kubelet, a subPath that
// is not in its volume becomes a directory with the mode of the volume.
static int open_source(const char *src) {
  static const char volumes[] = "/.tabernetes/v/";
  int fd = open(src, O_PATH | O_CLOEXEC);
  if (fd >= 0 || errno != ENOENT || strncmp(src, volumes, sizeof(volumes) - 1)) return fd;
  char p[4096];
  struct stat vol;
  snprintf(p, sizeof(p), "%s", src);
  char *s = strchr(p + sizeof(volumes) - 1, '/');
  if (!s) return -1;
  *s = 0;
  if (stat(p, &vol) < 0) return -1;
  *s = '/';
  do {
    if ((s = strchr(s + 1, '/'))) *s = 0;
    if (mkdir(p, 0700) == 0) {
      (void)!chown(p, -1, vol.st_gid);
      chmod(p, vol.st_mode & 07777);
    }
    if (s) *s = '/';
  } while (s);
  return open(src, O_PATH | O_CLOEXEC);
}

// prepare_child mounts what the container c sees, in a child of init that
// went into the root of the container: a mount path may cross a symlink of
// the image. The mounts are in the namespace of init and stay after the
// child. A container in a root of its own gets its root as a mount (df and
// /proc/mounts show "overlay" on /, as with containerd), /proc, /sys and the
// /dev of the pod (shared: pods share IPC).
static int prepare_child(ctr_t *c) {
  int dev = -1, *src = xmalloc((c->nmounts + 1) * sizeof(int));
  for (int i = 0; i < c->nmounts; i++) {
    src[i] = open_source(c->mounts[i].src);
    if (src[i] < 0) return fail("open %s: %s", c->mounts[i].src, errtext(errno));
  }
  char via[64];
  if (!is_root(c)) {
    dev = open("/dev", O_PATH | O_CLOEXEC);
    if (dev < 0) return fail("open /dev: %s", errtext(errno));
    if (mount(c->root, c->root, NULL, MS_BIND, NULL) < 0) return fail("bind %s: %s", c->root, errtext(errno));
    if (chroot(c->root) < 0 || chdir("/") < 0) return fail("chroot %s: %s", c->root, errtext(errno));
    mkdir("/proc", 0555);
    mkdir("/sys", 0555);
    mkdir("/dev", 0755);
    if (mount("proc", "/proc", "proc", 0, NULL) < 0) return fail("mount /proc: %s", errtext(errno));
    if (mount("sysfs", "/sys", "sysfs", 0, NULL) < 0) return fail("mount /sys: %s", errtext(errno));
    snprintf(via, sizeof(via), "/proc/self/fd/%d", dev);
    if (mount(via, "/dev", NULL, MS_BIND | MS_REC, NULL) < 0) return fail("mount /dev: %s", errtext(errno));
  }
  for (int i = 0; i < c->nmounts; i++) {
    mount_t *m = &c->mounts[i];
    struct stat st;
    if (fstat(src[i], &st) < 0) return fail("stat %s: %s", m->src, errtext(errno));
    struct stat dst;
    if (stat(m->dst, &dst) < 0) {
      if (S_ISDIR(st.st_mode)) mkdir_p(m->dst);
      else {
        char parent[4096];
        snprintf(parent, sizeof(parent), "%s", m->dst);
        char *slash = strrchr(parent, '/');
        if (slash && slash != parent) {
          *slash = 0;
          mkdir_p(parent);
        }
        int f = open(m->dst, O_CREAT | O_WRONLY | O_CLOEXEC, 0644);
        if (f >= 0) close(f);
      }
    }
    snprintf(via, sizeof(via), "/proc/self/fd/%d", src[i]);
    if (mount(via, m->dst, NULL, MS_BIND | MS_REC, NULL) < 0) return fail("mount %s: %s", m->dst, errtext(errno));
    if (m->ro && mount(NULL, m->dst, NULL, MS_REMOUNT | MS_BIND | MS_RDONLY, NULL) < 0) return fail("mount %s read-only: %s", m->dst, errtext(errno));
  }
  return 0;
}

// The termination log is a file of the pod that init binds into the
// container, a new one for each run.
static void term_log_path(int i, char *path, size_t n) { snprintf(path, n, "/.tabernetes/t/%d", i); }

static int term_log_new(ctr_t *c, int i) {
  if (!c->termination_log || !*c->termination_log || test_config) return 0;
  char path[64];
  term_log_path(i, path, sizeof(path));
  if (!c->nmounts || strcmp(c->mounts[c->nmounts - 1].src, path)) {
    mkdir_p("/.tabernetes/t");
    c->mounts = xrealloc(c->mounts, (c->nmounts + 1) * sizeof(mount_t));
    c->mounts[c->nmounts++] = (mount_t){.src = xstrdup(path), .dst = c->termination_log};
  }
  int f = open(path, O_CREAT | O_WRONLY | O_TRUNC | O_CLOEXEC, 0666);
  if (f < 0) return fail("open %s: %s", path, errtext(errno));
  fchmod(f, 0666);
  close(f);
  return 0;
}

// term_log_read reads what the kubelet reads of it: the first 4 KiB.
static size_t term_log_read(const ctr_t *c, int i, unsigned char *b, size_t n) {
  if (!c->termination_log || !*c->termination_log || test_config) return 0;
  char path[64];
  term_log_path(i, path, sizeof(path));
  int f = open(path, O_RDONLY | O_CLOEXEC);
  if (f < 0) return 0;
  ssize_t r = read(f, b, n);
  close(f);
  return r > 0 ? r : 0;
}

// ctr_prepare mounts the volumes and the system file systems of c, once.
static int ctr_prepare(ctr_t *c) {
  if (c->prepared) return 0;
  if (test_config || (is_root(c) && !c->nmounts)) {
    c->prepared = 1;
    return 0;
  }
  int errp[2];
  if (pipe2(errp, O_CLOEXEC) < 0) return fail("%s", errtext(errno));
  pid_t pid = fork();
  if (pid < 0) {
    close(errp[0]);
    close(errp[1]);
    return fail("%s", errtext(errno));
  }
  if (pid == 0) {
    err_msg[0] = 0;
    if (prepare_child(c) < 0) (void)!write(errp[1], err_msg, strlen(err_msg) + 1);
    _exit(0);
  }
  close(errp[1]);
  ssize_t n;
  while ((n = read(errp[0], err_msg, sizeof(err_msg) - 1)) < 0 && errno == EINTR) {}
  close(errp[0]);
  // the reaper of the loop would take it otherwise
  while (waitpid(pid, NULL, 0) < 0 && errno == EINTR) {}
  if (n > 0) {
    err_msg[n] = 0;
    return -1;
  }
  c->prepared = 1;
  return 0;
}

// proc_end_input tells the process that stdin ended. A tty has no end of its
// own, so it gets ^D, as a terminal does.
static void proc_end_input(proc_t *p) {
  if (p->stdin_fd < 0) return;
  if (p->pty >= 0) {
    char eot = 4;
    (void)!write(p->pty, &eot, 1);
    return;
  }
  close(p->stdin_fd);
  p->stdin_fd = -1;
}

static void proc_close(proc_t *p) {
  if (p->pty >= 0) {
    close(p->pty);
  } else {
    if (p->stdin_fd >= 0) close(p->stdin_fd);
    for (int i = 0; i < p->nout; i++)
      if (p->out[i] >= 0) close(p->out[i]);
  }
  p->pty = p->stdin_fd = p->out[0] = p->out[1] = -1;
}

static int proc_outputs_open(proc_t *p) {
  for (int i = 0; i < p->nout; i++)
    if (p->out[i] >= 0) return 1;
  return 0;
}

// ---- kubectl exec and attach ----

enum { S_REQUEST, S_EXEC, S_ATTACH };

typedef struct session {
  struct session *next;
  int fd, kind;
  buf_t in, out;
  proc_t proc; // of an exec
  int has_proc;
  int stdin_on;   // stdin frames go to the process
  buf_t pending;  // a stdin frame that is not written yet
  size_t written; // how much of it is
  int close_next; // stdin ended after the pending frame
  int closing;    // close once out is sent
  int gone;       // the peer went away
  int dropped;    // an attach that was too slow
  int ended;      // endStdin ran
  ctr_t *ctr;     // the container
} session_t;

static session_t *sessions;
static int console = -1;

static void frame(session_t *s, int type, const void *b, uint32_t n) {
  if (s->closing && type != OUT_EXIT && type != OUT_ERROR) return;
  unsigned char h[5] = {type, n >> 24, n >> 16, n >> 8, n};
  buf_add(&s->out, h, 5);
  if (n) buf_add(&s->out, b, n);
}

static void frame_code(session_t *s, int code) {
  unsigned char b[4] = {(uint32_t)code >> 24, (uint32_t)code >> 16, (uint32_t)code >> 8, code};
  frame(s, OUT_EXIT, b, 4);
}

static void frame_error(session_t *s, const char *msg) {
  frame(s, OUT_ERROR, msg, strlen(msg));
  s->closing = 1;
}

static int stdin_target(session_t *s) {
  if (!s->stdin_on) return -1;
  if (s->kind == S_EXEC) return s->proc.stdin_fd;
  return s->ctr->proc.stdin_fd;
}

// end_stdin: an exec closes the stdin of its command; an attach with
// stdinOnce closes the stdin of the container, once.
static void end_stdin(session_t *s) {
  if (s->kind == S_EXEC) {
    if (s->stdin_on) proc_end_input(&s->proc);
    return;
  }
  if (s->ended || !s->stdin_on) return;
  s->ended = 1;
  ctr_t *c = s->ctr;
  if (c->stdin_once && !c->stdin_closed && c->started && !c->exited) {
    c->stdin_closed = 1;
    proc_end_input(&c->proc);
  }
}

// write_pending writes the stdin frame that waits, and acknowledges it once
// it is written: the kubelet sends the next one only then.
static void write_pending(session_t *s) {
  if (!s->pending.len && !s->close_next) return;
  int fd = stdin_target(s);
  while (s->pending.len && fd >= 0) {
    ssize_t n = write(fd, s->pending.b + s->written, s->pending.len - s->written);
    if (n < 0 && errno == EINTR) continue;
    if (n < 0 && errno == EAGAIN) return;
    if (n <= 0) break; // the reader is gone: drop the rest
    s->written += n;
    if (s->written == s->pending.len) s->pending.len = 0;
  }
  int had = s->pending.len > 0 || !s->close_next;
  s->pending.len = s->written = 0;
  if (had) frame(s, OUT_STDIN_ACK, NULL, 0);
  if (s->close_next) {
    s->close_next = 0;
    end_stdin(s);
  }
}

static void session_frame(session_t *s, int type, const char *b, uint32_t n) {
  switch (type) {
  case IN_DATA:
    if (s->pending.len) {
      s->gone = 1; // the peer did not wait for the acknowledgement
      return;
    }
    if (stdin_target(s) < 0) {
      frame(s, OUT_STDIN_ACK, NULL, 0);
      return;
    }
    buf_add(&s->pending, b, n);
    if (!n) frame(s, OUT_STDIN_ACK, NULL, 0);
    else write_pending(s);
    break;
  case IN_CLOSE:
    if (s->pending.len) s->close_next = 1;
    else end_stdin(s);
    break;
  case IN_SIGNAL:
    if (n != 1) break;
    if (s->kind == S_ATTACH) ctr_kill(s->ctr, (unsigned char)b[0]);
    else if (s->has_proc && !s->proc.done) kill(-s->proc.pid, (unsigned char)b[0]);
    break;
  case IN_RESIZE:
    if (n == 4) {
      int pty = s->kind == S_EXEC ? s->proc.pty : s->ctr->proc.pty;
      set_size(pty, (unsigned char)b[0] << 8 | (unsigned char)b[1], (unsigned char)b[2] << 8 | (unsigned char)b[3]);
    }
    break;
  }
}

typedef struct {
  strv_t cmd;
  int tty, stdin_, attach, rows, cols, container;
  int start;   // with attach: start the container, so that the session gets all of its output
  int started; // tell when the process runs (OUT_STARTED)
  int offset;  // with attach: tell how much output came before this session (OUT_OFFSET)
  int stats;   // no process: what the containers use (session_stats)
  int usage;   // no process: what all of the machine uses (session_usage)
  char *volume, *file; // no process: a file of a volume of the pod (session_file)
  int disk;    // no process: what the pod wrote (session_disk), also into the volumes with these names
  strv_t volumes;
} request_t;

static void request_field(json_t *j, const char *k, void *arg) {
  request_t *r = arg;
  if (!strcmp(k, "cmd")) js_strings(j, &r->cmd);
  else if (!strcmp(k, "tty")) r->tty = js_bool(j);
  else if (!strcmp(k, "stdin")) r->stdin_ = js_bool(j);
  else if (!strcmp(k, "attach")) r->attach = js_bool(j);
  else if (!strcmp(k, "start")) r->start = js_bool(j);
  else if (!strcmp(k, "started")) r->started = js_bool(j);
  else if (!strcmp(k, "offset")) r->offset = js_bool(j);
  else if (!strcmp(k, "stats")) r->stats = js_bool(j);
  else if (!strcmp(k, "usage")) r->usage = js_bool(j);
  else if (!strcmp(k, "disk")) r->disk = 1, js_strings(j, &r->volumes);
  else if (!strcmp(k, "volume")) free(r->volume), r->volume = js_string(j);
  else if (!strcmp(k, "file")) free(r->file), r->file = js_string(j);
  else if (!strcmp(k, "rows")) r->rows = js_number(j);
  else if (!strcmp(k, "cols")) r->cols = js_number(j);
  else if (!strcmp(k, "container")) r->container = js_number(j);
  else js_skip(j);
}

static void ctr_start(int i);

// proc_usage adds the CPU time of a process and of its children that ended,
// and its memory: its part of the pages that it shares with others (PSS).
static void proc_usage(const char *pid, uint64_t *cpu_ms, uint64_t *mem_kb) {
  char path[300], *b, *p;
  unsigned long utime, stime, cutime, cstime, pss;
  snprintf(path, sizeof(path), "/proc/%s/stat", pid);
  // the name in the second field may have spaces and parentheses
  if ((b = read_file(path, NULL)) && (p = strrchr(b, ')')) &&
      sscanf(p + 1, " %*c %*d %*d %*d %*d %*d %*u %*u %*u %*u %*u %lu %lu %lu %lu", &utime, &stime, &cutime, &cstime) == 4)
    *cpu_ms += (utime + stime + cutime + cstime) * 1000 / sysconf(_SC_CLK_TCK);
  free(b);
  snprintf(path, sizeof(path), "/proc/%s/smaps_rollup", pid);
  if ((b = read_file(path, NULL)) && (p = strstr(b, "\nPss:")) && sscanf(p, " Pss: %lu", &pss) == 1) *mem_kb += pss;
  free(b);
}

// net_usage: the network ("net", then bytes, packets, errors and dropped packets
// of both directions).
static void net_usage(session_t *s) {
  char line[200], *b = read_file("/proc/net/dev", NULL), *p = b ? strstr(b, "eth0:") : NULL;
  unsigned long long n[8];
  if (p && sscanf(p, "eth0: %llu %llu %llu %llu %*u %*u %*u %*u %llu %llu %llu %llu", &n[0], &n[1], &n[2], &n[3], &n[4], &n[5], &n[6], &n[7]) == 8)
    frame(s, OUT_STDOUT, line, snprintf(line, sizeof(line), "net %llu %llu %llu %llu %llu %llu %llu %llu\n", n[0], n[1], n[2], n[3], n[4], n[5], n[6], n[7]));
  free(b);
}

// pod_usage: the other lines of session_stats, the network and the file system of
// each volume ("vol", its bytes, the free ones, how many files it can have, how
// many more, and the name of the volume).
static void pod_usage(session_t *s) {
  net_usage(s);
  char line[600];
  static const char dir[] = "/.tabernetes/v";
  DIR *d = opendir(dir);
  for (struct dirent *e; d && (e = readdir(d));) {
    char path[300];
    struct statfs f;
    snprintf(path, sizeof(path), "%s/%s", dir, e->d_name);
    if (e->d_name[0] == '.' || statfs(path, &f) < 0) continue;
    frame(s, OUT_STDOUT, line, snprintf(line, sizeof(line), "vol %llu %llu %llu %llu %s\n", (unsigned long long)f.f_blocks * f.f_bsize,
                                        (unsigned long long)f.f_bavail * f.f_bsize, (unsigned long long)f.f_files, (unsigned long long)f.f_ffree, e->d_name));
  }
  if (d) closedir(d);
}

// session_stats answers with a line for each container that runs: its number,
// ms of CPU since it started, KiB of memory. Its processes are the ones with
// its root file system: each container has a file system of its own.
static void session_stats(session_t *s) {
  uint64_t *use = xmalloc((nctrs + 1) * 2 * sizeof(*use));
  dev_t *dev = xmalloc((nctrs + 1) * sizeof(*dev));
  struct stat st;
  for (int i = 0; i < nctrs; i++) {
    use[2 * i] = ctrs[i]->cpu_ms;
    use[2 * i + 1] = 0;
    dev[i] = ctr_running(ctrs[i]) && stat(ctrs[i]->root, &st) == 0 ? st.st_dev : 0;
  }
  DIR *d = opendir("/proc");
  for (struct dirent *e; d && (e = readdir(d));) {
    char path[300];
    if (!isdigit((unsigned char)e->d_name[0]) || !strcmp(e->d_name, "1")) continue; // 1: init
    snprintf(path, sizeof(path), "/proc/%s/root", e->d_name);
    if (stat(path, &st) < 0) continue;
    for (int i = 0; i < nctrs; i++)
      if (dev[i] && dev[i] == st.st_dev) proc_usage(e->d_name, &use[2 * i], &use[2 * i + 1]);
  }
  if (d) closedir(d);
  for (int i = 0; i < nctrs; i++) {
    char line[80];
    if (dev[i]) frame(s, OUT_STDOUT, line, snprintf(line, sizeof(line), "%d %llu %llu\n", i, (unsigned long long)use[2 * i], (unsigned long long)use[2 * i + 1]));
  }
  pod_usage(s);
  frame(s, OUT_EXIT, "\0\0\0", 4);
  s->closing = 1;
  free(use);
  free(dev);
}

// session_usage answers with what all of the machine uses, also the containers in
// a node (join --here): ms of CPU of all its CPUs since the boot ("cpu"), KiB of
// memory ("mem"), and the line "net" of session_stats. It reads three files, so a
// meter may ask often.
static void session_usage(session_t *s) {
  char line[80], *b, *p;
  unsigned long long t[8], total, avail; // user, nice, system, idle, iowait, irq, softirq, steal
  if ((b = read_file("/proc/stat", NULL)) && sscanf(b, "cpu %llu %llu %llu %llu %llu %llu %llu %llu", &t[0], &t[1], &t[2], &t[3], &t[4], &t[5], &t[6], &t[7]) == 8)
    frame(s, OUT_STDOUT, line, snprintf(line, sizeof(line), "cpu %llu\n", (t[0] + t[1] + t[2] + t[5] + t[6] + t[7]) * 1000 / sysconf(_SC_CLK_TCK)));
  free(b);
  if ((b = read_file("/proc/meminfo", NULL)) && sscanf(b, "MemTotal: %llu", &total) == 1 && (p = strstr(b, "\nMemAvailable:")) && sscanf(p, " MemAvailable: %llu", &avail) == 1)
    frame(s, OUT_STDOUT, line, snprintf(line, sizeof(line), "mem %llu\n", total > avail ? total - avail : 0));
  free(b);
  net_usage(s);
  frame(s, OUT_EXIT, "\0\0\0", 4);
  s->closing = 1;
}

static uint64_t disk_bytes;

static int disk_add(const char *path, const struct stat *st, int type, struct FTW *f) {
  (void)path, (void)f;
  if (type == FTW_F || type == FTW_SL) disk_bytes += st->st_size;
  return 0;
}

// fs_used is the size of the files in a file system, those of the image too.
static uint64_t fs_used(const char *path) {
  struct statfs f;
  return statfs(path, &f) < 0 ? 0 : (uint64_t)(f.f_blocks - f.f_bfree) * f.f_bsize;
}

// session_disk answers with what the pod wrote: the bytes in each of these
// volumes ("vol", the bytes and the name), and for each container that runs what
// it added to its root file system (its number and the bytes). The volumes are in
// the root of the pod, which can be the one of a container.
static void session_disk(session_t *s, const strv_t *volumes) {
  char line[600], path[300];
  struct stat pod_st, st;
  uint64_t in_volumes = 0;
  int pod_ok = stat("/.tabernetes/v", &pod_st) == 0;
  for (int i = 0; i < volumes->n; i++) {
    disk_bytes = 0;
    snprintf(path, sizeof(path), "/.tabernetes/v/%s", volumes->v[i]);
    nftw(path, disk_add, 16, FTW_PHYS | FTW_MOUNT);
    in_volumes += disk_bytes;
    frame(s, OUT_STDOUT, line, snprintf(line, sizeof(line), "vol %llu %s\n", (unsigned long long)disk_bytes, volumes->v[i]));
  }
  for (int i = 0; i < nctrs; i++) {
    if (!ctr_running(ctrs[i]) || stat(ctrs[i]->root, &st) < 0) continue;
    uint64_t used = fs_used(ctrs[i]->root), base = ctrs[i]->disk;
    if (pod_ok && st.st_dev == pod_st.st_dev) base += in_volumes;
    frame(s, OUT_STDOUT, line, snprintf(line, sizeof(line), "%d %llu\n", i, (unsigned long long)(used > base ? used - base : 0)));
  }
  frame(s, OUT_EXIT, "\0\0\0", 4);
  s->closing = 1;
}

#define MAX_FILE (1 << 20)

// session_file answers with a file of a volume. A link in the volume does not
// lead out of it, as a container could have written it.
static void session_file(session_t *s, const char *volume, const char *file) {
  char path[300], b[8192];
  struct open_how how = {.flags = O_RDONLY | O_CLOEXEC | O_NONBLOCK, .resolve = RESOLVE_IN_ROOT};
  struct stat st;
  snprintf(path, sizeof(path), "/.tabernetes/v/%s", volume);
  int dir = -1, fd = -1;
  errno = ENOENT;
  if (!strchr(volume, '/')) dir = open(path, O_PATH | O_DIRECTORY | O_CLOEXEC);
  // EAGAIN: a mount or a rename came between, somewhere
  for (int i = 0; dir >= 0 && i < 100; i++)
    if ((fd = syscall(SYS_openat2, dir, file, &how, sizeof(how))) >= 0 || errno != EAGAIN) break;
  if (dir >= 0) {
    int e = errno;
    close(dir);
    errno = e;
  }
  if (fd < 0 || fstat(fd, &st) < 0) frame_error(s, errtext(errno));
  else if (!S_ISREG(st.st_mode) || st.st_size > MAX_FILE) frame_error(s, "not a regular file, or too large");
  else {
    ssize_t n;
    for (size_t left = MAX_FILE; left > 0 && (n = read(fd, b, sizeof(b) < left ? sizeof(b) : left)) > 0; left -= n) frame(s, OUT_STDOUT, b, n);
    frame_code(s, 0);
    s->closing = 1;
  }
  if (fd >= 0) close(fd);
}

static void session_request(session_t *s, const char *line, size_t n) {
  request_t r = {0};
  json_t j = {line, line + n, 0};
  if (js_object(&j, request_field, &r) < 0) {
    frame_error(s, "invalid request");
    goto out;
  }
  s->kind = r.attach ? S_ATTACH : S_EXEC;
  if (r.stats) {
    session_stats(s);
    goto out;
  }
  if (r.usage) {
    session_usage(s);
    goto out;
  }
  if (r.disk) {
    session_disk(s, &r.volumes);
    goto out;
  }
  if (r.volume && r.file) {
    session_file(s, r.volume, r.file);
    goto out;
  }
  if (r.container < 0 || r.container >= nctrs) {
    frame_error(s, "container not found");
    goto out;
  }
  ctr_t *c = s->ctr = ctrs[r.container];
  if (r.attach) {
    err_msg[0] = 0;
    if (r.start) ctr_start(r.container);
    if (!c->started || c->exited) {
      frame_error(s, err_msg[0] ? err_msg : "container not running");
      goto out;
    }
    s->stdin_on = r.stdin_ && c->proc.stdin_fd >= 0;
    if (c->proc.pty >= 0 && r.rows > 0) set_size(c->proc.pty, r.rows, r.cols);
    if (r.started) frame(s, OUT_STARTED, NULL, 0);
    if (r.offset) {
      uint64_t at = htobe64(c->written);
      frame(s, OUT_OFFSET, &at, sizeof(at));
    }
    goto out;
  }
  if (!r.cmd.n) {
    frame_error(s, "exec: no command specified");
    goto out;
  }
  if (!ctr_running(c)) {
    frame_error(s, "container not running");
    goto out;
  }
  if (proc_start(&s->proc, c, r.cmd.v, 1, r.tty, r.stdin_, r.rows, r.cols) < 0) {
    frame_error(s, err_msg);
    goto out;
  }
  s->has_proc = 1;
  s->stdin_on = r.stdin_;
  if (r.started) frame(s, OUT_STARTED, NULL, 0);
out:
  for (int i = 0; i < r.cmd.n; i++) free(r.cmd.v[i]);
  free(r.cmd.v);
  for (int i = 0; i < r.volumes.n; i++) free(r.volumes.v[i]);
  free(r.volumes.v);
  free(r.volume);
  free(r.file);
}

// session_input handles what came from the kubelet.
static void session_input(session_t *s) {
  for (;;) {
    if (s->closing || s->gone) return;
    if (s->kind == S_REQUEST) {
      char *nl = memchr(s->in.b, '\n', s->in.len);
      if (!nl) {
        if (s->in.len > MAX_FRAME) s->gone = 1;
        return;
      }
      size_t n = nl - s->in.b;
      session_request(s, s->in.b, n);
      buf_drop(&s->in, n + 1);
      continue;
    }
    if (s->in.len < 5) return;
    unsigned char *h = (unsigned char *)s->in.b;
    uint32_t n = (uint32_t)h[1] << 24 | h[2] << 16 | h[3] << 8 | h[4];
    if (n > MAX_FRAME) {
      s->gone = 1;
      return;
    }
    if (s->in.len < 5 + n) return;
    session_frame(s, h[0], s->in.b + 5, n);
    buf_drop(&s->in, 5 + n);
  }
}

static void session_free(session_t *s) {
  close(s->fd);
  if (s->has_proc) proc_close(&s->proc);
  buf_free(&s->in);
  buf_free(&s->out);
  buf_free(&s->pending);
  free(s);
}

// ---- the poll loop ----

static int listener = -1, sigfd = -1;

static void write_all(int fd, const char *b, size_t n) {
  while (n > 0) {
    ssize_t w = write(fd, b, n);
    if (w < 0 && errno == EINTR) continue;
    if (w <= 0) return;
    b += w;
    n -= w;
  }
}

// read_output reads one chunk of an output of p; it returns the bytes, 0 at
// the end, -1 if there is nothing now.
static ssize_t read_output(proc_t *p, int i, char *b, size_t n) {
  ssize_t r = read(p->out[i], b, n);
  if (r < 0 && (errno == EAGAIN || errno == EINTR)) return -1;
  if (r <= 0) {
    // the end, or EIO from a pty whose last slave closed
    if (p->pty < 0) close(p->out[i]);
    p->out[i] = -1;
    return 0;
  }
  return r;
}

static const char b64[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

static void base64(char *line, const unsigned char *b, size_t n) {
  size_t o = 0;
  for (size_t i = 0; i < n; i += 3) {
    uint32_t v = b[i] << 16 | (i + 1 < n ? b[i + 1] << 8 : 0) | (i + 2 < n ? b[i + 2] : 0);
    line[o++] = b64[v >> 18 & 63];
    line[o++] = b64[v >> 12 & 63];
    line[o++] = i + 1 < n ? b64[v >> 6 & 63] : '=';
    line[o++] = i + 2 < n ? b64[v & 63] : '=';
  }
  line[o] = 0;
}

// log_lines sends the output of container i as "log <i> <base64>" lines
// to the page: the console is the log of one container only.
static void log_lines(int idx, const unsigned char *b, size_t n) {
  static char line[4096];
  while (n > 0) {
    size_t k = n < 2048 ? n : 2048;
    base64(line, b, k);
    report("log %d %s", idx, line);
    b += k;
    n -= k;
  }
}

static int ctr_index(ctr_t *c) {
  for (int i = 0; i < nctrs; i++)
    if (ctrs[i] == c) return i;
  return -1;
}

static void ctr_output(ctr_t *c, int i) {
  static char b[32 << 10];
  ssize_t n = read_output(&c->proc, i, b, sizeof(b));
  if (n <= 0) return;
  c->written += n;
  if (c->stream) {
    // the session below has it
  } else if (c->console) {
    if (console >= 0) write_all(console, b, n);
  } else {
    log_lines(ctr_index(c), (unsigned char *)b, n);
  }
  for (session_t *s = sessions; s; s = s->next) {
    if (s->kind != S_ATTACH || s->ctr != c || s->closing || s->gone) continue;
    frame(s, c->proc.out_type[i], b, n);
    if (s->out.len > ATTACH_MAX_BUFFER) {
      // too slow: drop it rather than hold up the container
      s->dropped = 1;
      s->gone = 1;
    }
  }
}

// stream_full: the session that reads the container c has enough to send, so
// the container waits.
static int stream_full(ctr_t *c) {
  if (!c->stream) return 0;
  for (session_t *s = sessions; s; s = s->next)
    if (s->kind == S_ATTACH && s->ctr == c && !s->gone && s->out.len >= EXEC_HIGH_WATER) return 1;
  return 0;
}

static void exec_output(session_t *s, int i) {
  static char b[32 << 10];
  ssize_t n = read_output(&s->proc, i, b, sizeof(b));
  if (n > 0) frame(s, s->proc.out_type[i], b, n);
}

static void reap(void) {
  int status;
  pid_t pid;
  struct rusage ru;
  while ((pid = wait4(-1, &status, WNOHANG, &ru)) > 0) {
    proc_t *p = NULL;
    for (int i = 0; i < nctrs && !p; i++)
      if (ctrs[i]->started && !ctrs[i]->exited && pid == ctrs[i]->proc.pid) p = &ctrs[i]->proc;
    for (session_t *s = sessions; s && !p; s = s->next)
      if (s->has_proc && s->proc.pid == pid) {
        p = &s->proc;
        s->ctr->cpu_ms += (ru.ru_utime.tv_sec + ru.ru_stime.tv_sec) * 1000 + (ru.ru_utime.tv_usec + ru.ru_stime.tv_usec) / 1000;
      }
    if (!p || p->done) continue;
    p->done = 1;
    p->code = exit_code(status);
    // what is still in the pipes, unless a process in the background holds
    // them open
    p->drain_until = now_ms() + 1000;
  }
}

static void accept_sessions(void) {
  for (;;) {
    int fd = accept4(listener, NULL, NULL, SOCK_NONBLOCK | SOCK_CLOEXEC);
    if (fd < 0) return;
    session_t *s = xmalloc(sizeof(*s));
    memset(s, 0, sizeof(*s));
    s->fd = fd;
    s->proc.stdin_fd = s->proc.pty = s->proc.out[0] = s->proc.out[1] = -1;
    s->next = sessions;
    sessions = s;
  }
}

static void session_read(session_t *s) {
  char b[32 << 10];
  for (;;) {
    ssize_t n = read(s->fd, b, sizeof(b));
    if (n < 0 && errno == EINTR) continue;
    if (n < 0 && errno == EAGAIN) break;
    if (n <= 0) {
      s->gone = 1;
      return;
    }
    buf_add(&s->in, b, n);
    if (s->in.len > 2 * MAX_FRAME) break;
  }
  session_input(s);
}

static void session_write(session_t *s) {
  size_t sent = 0;
  while (sent < s->out.len) {
    ssize_t n = write(s->fd, s->out.b + sent, s->out.len - sent);
    if (n < 0 && errno == EINTR) continue;
    if (n < 0 && errno == EAGAIN) break;
    if (n <= 0) {
      s->gone = 1;
      s->out.len = 0;
      return;
    }
    sent += n;
  }
  if (sent) buf_drop(&s->out, sent);
}

// session_step moves a session on; it returns 0 when the session is done.
static int session_step(session_t *s, int64_t now) {
  if (s->kind == S_EXEC && s->has_proc) {
    proc_t *p = &s->proc;
    if (s->gone && !p->done) {
      // kubectl went away: so does the command, with its children
      kill(-p->pid, SIGKILL);
      return 1;
    }
    if (p->done && (!proc_outputs_open(p) || now >= p->drain_until)) {
      proc_close(p);
      s->has_proc = 0;
      frame_code(s, p->code);
      s->closing = 1;
    }
  }
  if (s->gone) {
    if (s->kind == S_ATTACH) end_stdin(s);
    return 0;
  }
  if (s->closing && !s->out.len) return 0;
  return 1;
}

// oom_kills is how often the kernel killed a process for lack of memory. It
// ends the container of that process with it (mm/oom_kill.c).
static long oom_kills(void) {
  size_t n;
  char *s = read_file("/proc/vmstat", &n);
  char *at = s ? strstr(s, "\noom_kill ") : NULL;
  long kills = at ? atol(at + 10) : 0;
  free(s);
  return kills;
}

static void ctr_step(ctr_t *c, int64_t now) {
  if (!c->started || c->exited || !c->proc.done) return;
  if (proc_outputs_open(&c->proc) && now < c->proc.drain_until) return;
  proc_close(&c->proc);
  ns_close(c);
  c->exited = 1;
  c->code = c->proc.code;
  static long seen;
  long kills = c->code == 128 + SIGKILL ? oom_kills() : 0;
  c->oom = kills > seen;
  if (c->oom) seen = kills;
  c->exit_at = now;
  for (session_t *s = sessions; s; s = s->next) {
    if (s->kind != S_ATTACH || s->ctr != c || s->gone) continue;
    if (!s->dropped) frame_code(s, c->code);
    s->closing = 1;
  }
}

static int attaches_left(ctr_t *c) {
  for (session_t *s = sessions; s; s = s->next)
    if (s->kind == S_ATTACH && s->ctr == c) return 1;
  return 0;
}

// ctr_start starts container i, again after it exited (a restart). A
// container that does not start reports its error and exit code 128, as the
// kubelet reports a StartError.
static void ctr_start(int i) {
  if (i < 0 || i >= nctrs) return;
  ctr_t *c = ctrs[i];
  if (c->started && !c->exited) return;
  c->started = c->exited = c->reported = c->stdin_closed = 0;
  c->written = 0;
  c->cpu_ms = 0;
  if (!c->prepared) c->disk = fs_used(c->root);
  int rows = c->tty ? 24 : 0, cols = c->tty ? 80 : 0;
  if (!c->args.n) fail("no command specified");
  if (!c->args.n || term_log_new(c, i) < 0 || ctr_prepare(c) < 0 || proc_start(&c->proc, c, c->args.v, 0, c->tty, c->stdin_, rows, cols) < 0) {
    report("error %d %s", i, err_msg);
    report("exit %d 128", i);
    return;
  }
  c->started = 1;
  if (identity[0]) report("user %d %s", i, identity);
  report("started %d", i);
}

// mount_host mounts a file system of the host (vm/host/tabfs.ts).
static int mount_host(const char *path, const char *options) {
  mkdir_p(path);
  if (mount(ROOT_TAG, path, "tabfs", 0, options) < 0) return fail("mount %s (%s): %s", path, options, errtext(errno));
  return 0;
}

// The persistent volumes are the mounts with the option export: tabfs hands
// the tree of such a mount to the host at a sync. Only they are synced: what a
// container wrote elsewhere would only go from the page cache to the memory
// of the page.
static void sync_volumes(void) {
  for (int i = 0; i < pod.nfs; i++) {
    const char *o = strstr(pod.fs[i].options, "export");
    if (!o || (o != pod.fs[i].options && o[-1] != ',') || (o[6] && o[6] != ',')) continue;
    int fd = open(pod.fs[i].path, O_RDONLY | O_DIRECTORY | O_CLOEXEC);
    if (fd < 0) continue;
    syncfs(fd);
    close(fd);
  }
}

#define TABFS_MAGIC 0x54414246

// sync_mount hands over the tree of a persistent volume that a program of
// container i mounted by itself, in its own mount namespace (join --here).
static void sync_mount(int i, const char *path) {
  if (i < 0 || i >= nctrs || !ctr_running(ctrs[i])) return;
  char at[640];
  snprintf(at, sizeof(at), "/proc/%d/root%s", ctrs[i]->proc.pid, path);
  int fd = open(at, O_RDONLY | O_DIRECTORY | O_CLOEXEC);
  if (fd < 0) return;
  // not the file system below it, when the volume is not mounted yet or not anymore
  struct statfs fs;
  if (fstatfs(fd, &fs) == 0 && fs.f_type == TABFS_MAGIC) syncfs(fd);
  close(fd);
}

// each_entry calls f for the entries of the directory at until it fails.
static int each_entry(int at, int (*f)(int at, const char *name, void *arg), void *arg) {
  int fd = openat(at, ".", O_RDONLY | O_DIRECTORY | O_CLOEXEC), rc = 0;
  DIR *d = fd < 0 ? NULL : fdopendir(fd);
  if (!d) {
    if (fd >= 0) close(fd);
    return -1;
  }
  for (struct dirent *e; !rc && (e = readdir(d));)
    if (strcmp(e->d_name, ".") && strcmp(e->d_name, "..")) rc = f(at, e->d_name, arg);
  closedir(d);
  return rc;
}

static int open_dir(int at, const char *name) { return openat(at, name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC); }

static int remove_entry(int at, const char *name, void *arg) {
  if (unlinkat(at, name, 0) == 0) return 0;
  int d = open_dir(at, name);
  if (d < 0) return -1;
  each_entry(d, remove_entry, arg);
  close(d);
  return unlinkat(at, name, AT_REMOVEDIR);
}

// copy_entry copies the file or directory name to the directory *to, with its
// mode and its owner.
static int copy_entry(int at, const char *name, void *to) {
  int dir = *(int *)to, in, out, rc = 0;
  struct stat st;
  if (fstatat(at, name, &st, AT_SYMLINK_NOFOLLOW) < 0) return -1;
  if (S_ISDIR(st.st_mode)) {
    if (mkdirat(dir, name, 0700) < 0) return -1;
    in = open_dir(at, name);
    out = open_dir(dir, name);
    if (in < 0 || out < 0 || each_entry(in, copy_entry, &out) < 0) rc = -1;
  } else {
    char b[4096];
    ssize_t n = -1;
    in = openat(at, name, O_RDONLY | O_NOFOLLOW | O_CLOEXEC);
    out = openat(dir, name, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0600);
    while (in >= 0 && out >= 0 && (n = read(in, b, sizeof(b))) > 0)
      if (write(out, b, n) != n) break;
    if (n != 0) rc = -1;
  }
  if (!rc && (fchown(out, st.st_uid, st.st_gid) < 0 || fchmod(out, st.st_mode & 07777) < 0)) rc = -1;
  int e = errno;
  if (in >= 0) close(in);
  if (out >= 0) close(out);
  errno = e;
  return rc;
}

static int copy_dir(int at, const char *name, void *to) {
  struct stat st;
  if (fstatat(at, name, &st, AT_SYMLINK_NOFOLLOW) < 0) return -1;
  return S_ISDIR(st.st_mode) ? copy_entry(at, name, to) : 0;
}

// copy_link points the link name in the directory *to where the one here points.
static int copy_link(int at, const char *name, void *to) {
  static const char tmp[] = "..data_tmp";
  int dir = *(int *)to;
  char want[4096], has[4096];
  ssize_t n = readlinkat(at, name, want, sizeof(want) - 1);
  if (n < 0) return errno == EINVAL ? 0 : -1; // no link
  want[n] = 0;
  if (readlinkat(dir, name, has, sizeof(has)) == n && !memcmp(want, has, n)) return 0;
  unlinkat(dir, tmp, 0);
  return symlinkat(want, dir, tmp) < 0 ? -1 : renameat(dir, tmp, dir, name);
}

// drop_old removes the link or the ..<stamp> directory name that the directory
// *from does not have.
static int drop_old(int at, const char *name, void *from) {
  struct stat st;
  if (fstatat(at, name, &st, AT_SYMLINK_NOFOLLOW) < 0) return -1;
  if (!S_ISLNK(st.st_mode) && strncmp(name, "..", 2)) return 0;
  if (faccessat(*(int *)from, name, F_OK, AT_SYMLINK_NOFOLLOW) < 0) remove_entry(at, name, NULL);
  return 0;
}

// update_volume brings the files of a ConfigMap up to date as the AtomicWriter
// of the kubelet does it. The volume has a directory ..<stamp> with the files,
// the link ..data to it, and a link through ..data for each file. from has a
// new ..<stamp>: it is copied, then the rename of ..data switches all files at
// once, then the links and directories that are not needed anymore go.
static int update_volume(const char *from, const char *volume) {
  int f = open(from, O_RDONLY | O_DIRECTORY | O_CLOEXEC), v = open(volume, O_RDONLY | O_DIRECTORY | O_CLOEXEC);
  int rc = f < 0 || v < 0 || each_entry(f, copy_dir, &v) < 0 || copy_link(f, "..data", &v) < 0 || each_entry(f, copy_link, &v) < 0 ? -1 : 0;
  if (rc < 0) fail("update %s: %s", volume, errtext(errno));
  else each_entry(v, drop_old, &f);
  if (f >= 0) close(f);
  if (v >= 0) close(v);
  umount2(from, MNT_DETACH);
  rmdir(from);
  return rc;
}

static int set_memory(int64_t bytes);

// ctr_renew gives a container that exited a new root: the files of its image,
// without what it wrote. The root of the pod itself stays, also when it was the
// one of the container: the volumes are in it.
static void ctr_renew(int i, const char *options, const char *root) {
  ctr_t *c = ctrs[i];
  if (c->started && !c->exited) return;
  if (!is_root(c)) {
    while (umount2(c->root, MNT_DETACH) == 0) {} // its bind mount and the file system
  }
  if (mount_host(root, options) < 0) {
    report("fail %s", err_msg);
    return;
  }
  if (is_root(c)) c->root = xstrdup(root);
  c->prepared = 0;
}

// command runs a line of the page: "start <i>", "kill <i> <signal>", "add <i>
// <path>" (kubectl debug: a container in a file), "mount <options> <path>"
// (the image of that container), "update <i> <path> <volume>" (new files for a
// ConfigMap), "syncfs <i> <path>" (a volume that container i mounted, before a
// "sync"), "sync" (the page writes the persistent volumes back: tabfs hands
// the tree of a volume to the host at a sync), "memory <bytes>" (the limit of
// the RAM: the kernel takes pages up to it when it needs them), "renew <i>
// <options> <path>" (a container that starts again, with the files of its image).
static void command(char *line) {
  int i, sig;
  long long memory;
  char path[512], volume[512], options[128];
  if (!strcmp(line, "sync")) {
    sync_volumes();
    report("synced");
  } else if (sscanf(line, "syncfs %d %511s", &i, path) == 2) {
    sync_mount(i, path);
  } else if (sscanf(line, "memory %lld", &memory) == 1) {
    if (set_memory(memory) < 0) report("memory %lld %s", memory, err_msg);
    else report("memory %lld", memory);
  } else if (sscanf(line, "start %d", &i) == 1) {
    ctr_start(i);
  } else if (sscanf(line, "renew %d %127s %511s", &i, options, path) == 3) {
    if (i >= 0 && i < nctrs) ctr_renew(i, options, path);
  } else if (sscanf(line, "kill %d %d", &i, &sig) == 2) {
    if (i >= 0 && i < nctrs) ctr_kill(ctrs[i], sig);
  } else if (sscanf(line, "mount %127s %511s", options, path) == 2) {
    if (mount_host(path, options) < 0) report("fail %s", err_msg);
  } else if (sscanf(line, "update %d %511s %511s", &i, path, volume) == 3) {
    // the containers go on with the old files
    if (update_volume(path, volume) < 0) dprintf(console, "%s\n", err_msg);
    report("updated %d", i);
  } else if (sscanf(line, "add %d %511s", &i, path) == 2 && i >= 0) {
    if (load_container(i, path) < 0) report("fail %s", err_msg);
  }
}

static int control_in = -1; // where the commands come from
static buf_t control_buf;

static void control_read(void) {
  char b[1024];
  ssize_t n = read(control_in, b, sizeof(b));
  if (n <= 0) {
    if (n == 0 || (errno != EAGAIN && errno != EINTR)) control_in = -1;
    return;
  }
  buf_add(&control_buf, b, n);
  for (;;) {
    char *nl = memchr(control_buf.b, '\n', control_buf.len);
    if (!nl) break;
    *nl = 0;
    size_t len = nl - control_buf.b;
    if (len && control_buf.b[len - 1] == '\r') control_buf.b[len - 1] = 0;
    command(control_buf.b);
    buf_drop(&control_buf, len + 1);
  }
}

// loop runs the containers and the sessions until the page ends the VM.
static void loop(void) {
  struct pollfd *fds = NULL;
  void **who = NULL; // what each pollfd is for
  int *what = NULL;
  int cap = 0;
  for (;;) {
    int64_t now = now_ms();
    // While the reader holds up the output of a process that has exited, the
    // time to drain it does not run.
    for (int i = 0; i < nctrs; i++)
      if (ctrs[i]->proc.done && stream_full(ctrs[i])) ctrs[i]->proc.drain_until = now + 1000;
    for (session_t *s = sessions; s; s = s->next)
      if (s->has_proc && s->proc.done && s->out.len >= EXEC_HIGH_WATER) s->proc.drain_until = now + 1000;
    for (int i = 0; i < nctrs; i++) ctr_step(ctrs[i], now);
    for (session_t **pp = &sessions; *pp;) {
      session_t *s = *pp;
      if (!session_step(s, now)) {
        *pp = s->next;
        session_free(s);
      } else {
        pp = &s->next;
      }
    }
    for (int i = 0; i < nctrs; i++) {
      ctr_t *c = ctrs[i];
      if (c->exited && !c->reported && (!attaches_left(c) || now - c->exit_at >= 500)) {
        // let kubectl attach see the end before the page stops the VM
        static unsigned char message[TERM_LOG_MAX];
        static char line[TERM_LOG_MAX / 3 * 4 + 8];
        size_t len = term_log_read(c, i, message, sizeof(message));
        base64(line, message, len);
        if (c->oom) report("oom %d", i);
        report("exit %d %d%s%s", i, c->code, len ? " " : "", line);
        c->reported = 1;
      }
    }
    int n = 0;
    int64_t deadline = -1;
#define ADD(fd_, ev_, who_, what_)                                     \
  do {                                                                 \
    if (n == cap) {                                                    \
      cap = cap ? cap * 2 : 32;                                        \
      fds = xrealloc(fds, cap * sizeof(*fds));                         \
      who = xrealloc(who, cap * sizeof(*who));                         \
      what = xrealloc(what, cap * sizeof(*what));                      \
    }                                                                  \
    fds[n] = (struct pollfd){.fd = (fd_), .events = (ev_)};           \
    who[n] = (who_);                                                   \
    what[n] = (what_);                                                 \
    n++;                                                               \
  } while (0)
    ADD(sigfd, POLLIN, NULL, 0);
    if (listener >= 0) ADD(listener, POLLIN, NULL, 1);
    if (control_in >= 0) ADD(control_in, POLLIN, NULL, 4);
    for (int k = 0; k < nctrs; k++) {
      ctr_t *c = ctrs[k];
      if (c->started && !c->exited) {
        for (int i = 0; i < c->proc.nout; i++)
          if (c->proc.out[i] >= 0 && !stream_full(c)) ADD(c->proc.out[i], POLLIN, c, 2 + i);
        if (c->proc.done && (deadline < 0 || c->proc.drain_until < deadline)) deadline = c->proc.drain_until;
      }
      if (c->exited && !c->reported) {
        int64_t d = c->exit_at + 500;
        if (deadline < 0 || d < deadline) deadline = d;
      }
    }
    for (session_t *s = sessions; s; s = s->next) {
      ADD(s->fd, (s->closing ? 0 : POLLIN) | (s->out.len ? POLLOUT : 0), s, 10);
      if (s->has_proc) {
        if (s->out.len < EXEC_HIGH_WATER)
          for (int i = 0; i < s->proc.nout; i++)
            if (s->proc.out[i] >= 0) ADD(s->proc.out[i], POLLIN, s, 20 + i);
        if (s->proc.done && (deadline < 0 || s->proc.drain_until < deadline)) deadline = s->proc.drain_until;
      }
      if (s->pending.len && stdin_target(s) >= 0) ADD(stdin_target(s), POLLOUT, s, 30);
    }
#undef ADD
    int timeout = -1;
    if (deadline >= 0) timeout = deadline > now ? (int)(deadline - now) : 0;
    if (poll(fds, n, timeout) < 0) {
      if (errno == EINTR) continue;
      continue;
    }
    for (int i = 0; i < n; i++) {
      if (!fds[i].revents) continue;
      session_t *s = who[i];
      switch (what[i]) {
      case 0: {
        struct signalfd_siginfo si;
        while (read(sigfd, &si, sizeof(si)) > 0) {}
        reap();
        break;
      }
      case 1: accept_sessions(); break;
      case 2:
      case 3: {
        ctr_t *c = who[i];
        if (c->started && !c->exited && c->proc.out[what[i] - 2] == fds[i].fd) ctr_output(c, what[i] - 2);
        break;
      }
      case 4: control_read(); break;
      case 10:
        if (fds[i].revents & POLLOUT) session_write(s);
        if (fds[i].revents & (POLLIN | POLLHUP | POLLERR)) session_read(s);
        break;
      case 20:
      case 21:
        if (s->has_proc && s->proc.out[what[i] - 20] == fds[i].fd) exec_output(s, what[i] - 20);
        break;
      case 30: write_pending(s); break;
      }
    }
    // the output that came in; a session freed above is not in fds
    for (session_t *s = sessions; s; s = s->next) session_write(s);
  }
}

// ---- warm ----

// The page sends "warm" instead of "go" to a VM that it throws away
// afterwards (ctab/podworker.ts). The browser optimises the code of the
// kernel and the CPU only after it ran for a while, and that code is shared
// by all pods of a tab: the first pod of a tab ran on slow code. The work
// here is what the start of a program does: fork, exec, page faults, files,
// pipes, TCP over loopback and a loop that the JIT of the CPU compiles.
//
// The browser also compiles a function of the kernel only when it is first
// called, on the thread of the pod: what no VM of the tab ran before, the
// first pod pays for (22 of the 300 ms of a first nginx pod, 580 functions).
// So warm also starts a pod (warm_pod), and its program makes the system
// calls of shells and servers (warm_calls).

#ifndef WARM_CHILDREN
#define WARM_CHILDREN 2
#endif

static void warm_io(int in, int out, char *buf, size_t n, int rounds) {
  for (int i = 0; i < rounds; i++) {
    size_t done = 0;
    while (done < n) {
      ssize_t w = write(out, buf + done, n - done < 4096 ? n - done : 4096);
      if (w <= 0) return;
      ssize_t r = read(in, buf, w);
      if (r <= 0) return;
      done += w;
    }
  }
}

static int cmp_u32(const void *a, const void *b) {
  uint32_t x = *(const uint32_t *)a, y = *(const uint32_t *)b;
  return x < y ? -1 : x > y;
}

#define WARM_DIR "/warm.d"
// a script that this program runs: main ends at once when it is its interpreter
#define WARM_SCRIPT WARM_DIR "/x"

static void warm_handler(int sig) { (void)sig; }

static void *warm_thread(void *arg) {
  syscall(SYS_futex, arg, 1 /* FUTEX_WAKE */, 1, NULL, NULL, 0);
  return arg;
}

// warm_calls makes the system calls that a shell and a server make and the
// rest of warm_child does not: each one is code of the kernel that the
// browser compiles at its first call. buf has 64 KiB.
static uint32_t warm_calls(char *buf) {
  uint32_t sum = 0;
  int one = 1;
  char name[256];
  struct utsname un;
  struct sysinfo si;
  struct statfs sf;
  struct stat st;
  uname(&un);
  sysinfo(&si);
  statfs("/", &sf);
  sum += getuid() + geteuid() + getgid() + getegid() + getppid() + gettid();
  if (getcwd(name, sizeof(name))) sum += name[0];
  if (getrandom(name, 16, 0) > 0) sum += name[0];
  umask(umask(022));
  prctl(PR_SET_NAME, "warm");
  syscall(SYS_brk, 0);
  sum += access("/proc/self/exe", X_OK) + faccessat(AT_FDCWD, "/", R_OK, AT_EACCESS);
  sum += readlink("/proc/self/fd/1", name, sizeof(name));
  int root = open("/", O_RDONLY | O_DIRECTORY | O_CLOEXEC), null = open("/dev/null", O_RDWR | O_CLOEXEC);
  if (root >= 0) {
    int copy = fcntl(root, F_DUPFD_CLOEXEC, 10);
    sum += fchdir(root);
    if (copy >= 0) close(copy);
    close(root);
  }
  if (null >= 0) {
    sum += write(null, buf, 1) + read(null, buf, 1) + lseek(null, 0, SEEK_CUR);
    close(null);
  }
  // memory that processes share
  char *shared = mmap(NULL, 8192, PROT_READ | PROT_WRITE, MAP_SHARED | MAP_ANONYMOUS, -1, 0);
  if (shared != MAP_FAILED) {
    shared[0] = shared[4096] = 1;
    munmap(shared, 8192);
  }
  DIR *d = opendir("/");
  if (d) {
    while (readdir(d)) sum++;
    closedir(d);
  }
  // a file: written in pieces, read at a place, mapped, renamed, with new attributes
  mkdir(WARM_DIR, 0700);
  int fd = open(WARM_DIR "/a", O_RDWR | O_CREAT | O_TRUNC | O_CLOEXEC, 0600);
  if (fd >= 0) {
    struct iovec iov[2] = {{buf, 4096}, {buf + 4096, 4096}};
    sum += writev(fd, iov, 2) + pwrite(fd, buf, 4096, 8192) + pread(fd, buf, 4096, 4096);
    fchmod(fd, 0644);
    sum += fchown(fd, 0, 0);
    futimens(fd, NULL);
    fsetxattr(fd, "user.warm", "1", 1, 0);
    fgetxattr(fd, "user.warm", name, sizeof(name));
    posix_fadvise(fd, 0, 0, POSIX_FADV_SEQUENTIAL);
    fstat(fd, &st);
    sum += chown(WARM_DIR "/a", 0, 0);
    char *map = mmap(NULL, 12288, PROT_READ, MAP_PRIVATE, fd, 0);
    if (map != MAP_FAILED) {
      for (int i = 0; i < 12288; i += 512) sum += map[i];
      if (mprotect(map, 4096, PROT_READ | PROT_WRITE) == 0) map[0] = 1;
      munmap(map, 12288);
    }
    rename(WARM_DIR "/a", WARM_DIR "/b");
  }
  // a signal with a handler
  struct sigaction sa = {.sa_handler = warm_handler};
  stack_t ss = {.ss_sp = buf + 32768, .ss_size = 32768}, off = {.ss_flags = SS_DISABLE};
  sigaltstack(&ss, NULL);
  sigaction(SIGUSR1, &sa, NULL);
  kill(getpid(), SIGUSR1);
  sigaltstack(&off, NULL);
  signal(SIGUSR1, SIG_DFL);
  // what a server waits with: poll, epoll, an eventfd, UNIX sockets
  int ev = eventfd(0, EFD_CLOEXEC | EFD_NONBLOCK), ep = epoll_create1(EPOLL_CLOEXEC), sp[2], pp[2];
  if (pipe2(pp, O_CLOEXEC) == 0) {
    struct pollfd pf[2] = {{.fd = pp[0], .events = POLLIN}, {.fd = 1, .events = POLLOUT}};
    sum += write(pp[1], buf, 1) + poll(pf, 2, 0);
    ioctl(pp[0], FIONREAD, &one);
    close(pp[0]);
    close(pp[1]);
    one = 1;
  }
  if (ev >= 0 && ep >= 0 && socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, sp) == 0) {
    struct epoll_event e = {.events = EPOLLIN, .data.fd = sp[0]}, got[4];
    epoll_ctl(ep, EPOLL_CTL_ADD, sp[0], &e);
    e.data.fd = ev;
    epoll_ctl(ep, EPOLL_CTL_ADD, ev, &e);
    sum += write(sp[1], buf, 100) + eventfd_write(ev, 1);
    sum += epoll_wait(ep, got, 4, 0);
    struct pollfd pf[2] = {{.fd = sp[0], .events = POLLIN}, {.fd = ev, .events = POLLIN}};
    sum += poll(pf, 2, 0);
    sum += recv(sp[0], buf, 100, 0);
    epoll_ctl(ep, EPOLL_CTL_DEL, sp[0], NULL);
    close(sp[0]);
    close(sp[1]);
  }
  if (ev >= 0) close(ev);
  if (ep >= 0) close(ep);
  struct sockaddr_un ua = {.sun_family = AF_UNIX, .sun_path = WARM_DIR "/s"};
  int ul = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0), uc = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
  if (ul >= 0 && uc >= 0 && bind(ul, (struct sockaddr *)&ua, sizeof(ua)) == 0 && listen(ul, 1) == 0 && connect(uc, (struct sockaddr *)&ua, sizeof(ua)) == 0) {
    int us = accept4(ul, NULL, NULL, SOCK_CLOEXEC);
    if (us >= 0) close(us);
  }
  if (ul >= 0) close(ul);
  if (uc >= 0) close(uc);
  // TCP as a server has it: options, a file sent with sendfile, a socket for IPv6; and UDP
  int l = socket(AF_INET, SOCK_STREAM | SOCK_CLOEXEC, 0);
  struct sockaddr_in a = {.sin_family = AF_INET, .sin_addr.s_addr = htonl(INADDR_LOOPBACK)};
  socklen_t alen = sizeof(a);
  if (l >= 0) setsockopt(l, SOL_SOCKET, SO_REUSEADDR, &one, sizeof(one));
  if (l >= 0 && bind(l, (struct sockaddr *)&a, sizeof(a)) == 0 && listen(l, 1) == 0 && getsockname(l, (struct sockaddr *)&a, &alen) == 0) {
    int c = socket(AF_INET, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (c >= 0 && connect(c, (struct sockaddr *)&a, sizeof(a)) == 0) {
      struct pollfd pl = {.fd = l, .events = POLLIN};
      sum += poll(&pl, 1, 0);
      int s = accept4(l, NULL, NULL, SOCK_CLOEXEC);
      if (s >= 0) {
        setsockopt(s, IPPROTO_TCP, TCP_NODELAY, &one, sizeof(one));
        setsockopt(s, SOL_SOCKET, SO_KEEPALIVE, &one, sizeof(one));
        off_t at = 0;
        struct iovec iov[2] = {{buf, 100}, {buf + 100, 100}};
        if (fd >= 0) sum += sendfile(s, fd, &at, 8192);
        sum += writev(s, iov, 2);
        shutdown(s, SHUT_WR);
        while (recv(c, buf, 4096, 0) > 0) sum++;
        close(s);
      }
    }
    if (c >= 0) close(c);
  }
  if (l >= 0) close(l);
  int s6 = socket(AF_INET6, SOCK_STREAM | SOCK_CLOEXEC, 0);
  if (s6 >= 0) {
    struct sockaddr_in6 a6 = {.sin6_family = AF_INET6};
    setsockopt(s6, IPPROTO_IPV6, IPV6_V6ONLY, &one, sizeof(one));
    if (bind(s6, (struct sockaddr *)&a6, sizeof(a6)) == 0) listen(s6, 1);
    close(s6);
  }
  int u = socket(AF_INET, SOCK_DGRAM | SOCK_CLOEXEC, 0);
  if (u >= 0) {
    a.sin_port = htons(9);
    sum += sendto(u, "", 1, 0, (struct sockaddr *)&a, sizeof(a));
    close(u);
  }
  // a thread
  pthread_t t;
  uint32_t word = 0;
  if (pthread_create(&t, NULL, warm_thread, &word) == 0) pthread_join(t, NULL);
  // a process that gives up root, as most servers do
  pid_t user = fork();
  if (user == 0) {
    gid_t gid = 65534;
    _exit(setgroups(1, &gid) < 0 || setgid(gid) < 0 || setuid(65534) < 0);
  }
  if (user > 0) waitpid(user, NULL, 0);
  // a script: the kernel starts its interpreter
  int x = open(WARM_SCRIPT, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0700);
  if (x >= 0) {
    sum += write(x, "#!/proc/self/exe\n", 17);
    close(x);
    pid_t pid = fork();
    if (pid == 0) {
      char *argv[] = {"x", NULL}, *envp[] = {NULL};
      execve(WARM_SCRIPT, argv, envp);
      _exit(127);
    }
    if (pid > 0) waitpid(pid, NULL, 0);
  }
  if (fd >= 0) close(fd);
  unlink(WARM_SCRIPT);
  unlink(WARM_DIR "/s");
  unlink(WARM_DIR "/b");
  rmdir(WARM_DIR);
  return sum;
}

// warm_child is the program that warm starts, as /init with the name "warm".
static int warm_child(void) {
  // memory: page faults, then loops over it
  size_t n = 256 << 10;
  uint32_t *m = mmap(NULL, n, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  if (m == MAP_FAILED) return 1;
  uint32_t x = 2463534242u, sum = 0;
  for (size_t i = 0; i < n / 4; i++) {
    x ^= x << 13, x ^= x >> 17, x ^= x << 5;
    m[i] = x;
  }
  for (int k = 0; k < 4; k++)
    for (size_t i = 0; i < n / 4; i++) sum = sum * 31 + (m[i] >> (k & 7));
  qsort(m, 2048, sizeof(*m), cmp_u32);
  char *buf = (char *)m;
  // text: what the C library does with strings
  char line[256];
  for (int i = 0; i < 300; i++) {
    int l = snprintf(line, sizeof(line), "%d %s %08x %lld\n", i, "warm", sum + i, (long long)i * 1000003);
    sum += strlen(line) + (memchr(line, '\n', l) != NULL) + strtol(line, NULL, 10);
  }
  // numbers with a point: the CPU has code of its own for them
  volatile double f = 1.5;
  volatile float g = 0.25f;
  for (int i = 1; i < 2000; i++) {
    f = f * 1.0001 + (double)i / 3.0 - g;
    g = (float)f * 0.5f + (float)(i & 7);
    if (f > 1e6) f = (double)(long)(f / 1024.0);
    sum += (uint32_t)f + (uint32_t)(int)g;
  }
  snprintf(line, sizeof(line), "%.3f %g", f, (double)g);
  sum += (uint32_t)strtod(line, NULL);
  // files of the kernel and of the initramfs
  static const char *const files[] = {"/proc/self/status", "/proc/self/maps", "/proc/meminfo", "/proc/stat", "/proc/mounts", "/proc/filesystems",
                                      "/proc/sys/kernel/osrelease", "/sys/devices/system/cpu/online", "/init"};
  for (size_t i = 0; i < sizeof(files) / sizeof(files[0]); i++) {
    size_t len;
    char *b = read_file(files[i], &len);
    struct stat st;
    stat(files[i], &st);
    free(b);
  }
  int fd = open("/warm.tmp", O_RDWR | O_CREAT | O_TRUNC | O_CLOEXEC, 0600);
  if (fd >= 0) {
    for (int i = 0; i < 16; i++) (void)!write(fd, buf + i * 4096, 4096);
    lseek(fd, 0, SEEK_SET);
    while (read(fd, buf, 16384) > 0) {}
    close(fd);
    unlink("/warm.tmp");
  }
  // a pipe and a TCP connection over loopback
  int p[2];
  if (pipe(p) == 0) {
    warm_io(p[0], p[1], buf, 32768, 1);
    close(p[0]);
    close(p[1]);
  }
  int l = socket(AF_INET, SOCK_STREAM | SOCK_CLOEXEC, 0);
  struct sockaddr_in a = {.sin_family = AF_INET, .sin_addr.s_addr = htonl(INADDR_LOOPBACK)};
  socklen_t alen = sizeof(a);
  if (l >= 0 && bind(l, (struct sockaddr *)&a, sizeof(a)) == 0 && listen(l, 1) == 0 && getsockname(l, (struct sockaddr *)&a, &alen) == 0) {
    int c = socket(AF_INET, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (c >= 0 && connect(c, (struct sockaddr *)&a, sizeof(a)) == 0) {
      int s = accept(l, NULL, NULL);
      if (s >= 0) {
        warm_io(s, c, buf, 32768, 1);
        close(s);
      }
    }
    if (c >= 0) close(c);
  }
  if (l >= 0) close(l);
  sum += warm_calls(buf);
  munmap(m, n);
  return sum == 0;
}

// ---- stage 0 ----

// What a container gets in /dev, /proc and /sys. Stage 0 mounts them before
// the page saves the VM and moves them into the root of the pod after "go":
// a restored VM does not mount them again.
static const struct {
  const char *fs, *dir, *data;
} mounts[] = {
    {"proc", "/proc", NULL},
    {"sysfs", "/sys", NULL},
    {"devtmpfs", "/dev", NULL},
    {"devpts", "/dev/pts", "newinstance,ptmxmode=0666"},
    {"tmpfs", "/dev/shm", "mode=1777"},
};

// What a node of a cluster has beside the mounts: containerd lets every user
// bind the ports below 1024 and ping, the kubelet allows overcommit, and
// elasticsearch wants more maps than the default of the kernel. kubectl
// port-forward connects to 127.0.0.1 in the pod: here such packets come in
// on eth0 (connect() in host/tcpip.ts), and nobody else can send them.
static const char *const sysctls[][2] = {
    {"/proc/sys/net/ipv4/ip_unprivileged_port_start", "0"},
    {"/proc/sys/net/ipv4/ping_group_range", "0 2147483647"},
    {"/proc/sys/net/ipv4/conf/all/route_localnet", "1"},
    // The kernel sizes the largest buffer of a TCP socket by its memory. A
    // pod has the limits of a node with a few GiB: between two pods, sender
    // and receiver wait for each other less (AGENTS.md, "Network: large
    // transfers"). A new network namespace copies them.
    {"/proc/sys/net/ipv4/tcp_rmem", "4096 131072 6291456"},
    {"/proc/sys/net/ipv4/tcp_wmem", "4096 16384 4194304"},
    {"/proc/sys/vm/overcommit_memory", "1"},
    {"/proc/sys/vm/max_map_count", "1048576"},
    // Programs get the same addresses at every start. The mappings go up from
    // a quarter of the address space then: below the stack, as is the default,
    // they would be 128 MiB from its top, where both share the entries of the
    // TLB (cpu/AGENTS.md, "Fixed addresses").
    {"/proc/sys/kernel/randomize_va_space", "0"},
    {"/proc/sys/vm/legacy_va_layout", "1"},
    // The disk behind the page cache is the memory of the page (tabfs: the
    // pages that the kernel writes back go to a store of the host), so a
    // page that is written back early is in memory twice for nothing. The
    // kernel writes back when it needs the memory, not by the clock; the
    // persistent volumes are synced by the page (sync_volumes).
    {"/proc/sys/vm/dirty_writeback_centisecs", "0"},
    {"/proc/sys/vm/dirty_background_ratio", "50"},
    {"/proc/sys/vm/dirty_ratio", "70"},
};

static void set_limits(void) {
  for (size_t i = 0; i < sizeof(sysctls) / sizeof(sysctls[0]); i++) {
    int fd = open(sysctls[i][0], O_WRONLY | O_CLOEXEC);
    if (fd < 0) continue;
    (void)!write(fd, sysctls[i][1], strlen(sysctls[i][1]));
    close(fd);
  }
  // the kernel derives the limit of processes from the memory
  setrlimit(RLIMIT_NOFILE, &(struct rlimit){1024, 524288});
  setrlimit(RLIMIT_NPROC, &(struct rlimit){RLIM_INFINITY, RLIM_INFINITY});
}

static int mount_dev_proc_sys(void) {
  for (size_t i = 0; i < sizeof(mounts) / sizeof(mounts[0]); i++) {
    mkdir(mounts[i].dir, 0755);
    if (mount(mounts[i].fs, mounts[i].dir, mounts[i].fs, 0, mounts[i].data) < 0 && errno != EBUSY)
      return fail("mount %s: %s", mounts[i].dir, errtext(errno));
  }
  // programs open /dev/ptmx, the pairs are in the instance of /dev/pts
  unlink("/dev/ptmx");
  (void)!symlink("pts/ptmx", "/dev/ptmx");
  // What a container runtime puts into /dev: the log files of nginx are
  // links to /dev/stdout and /dev/stderr. A container that does not run as
  // root opens the console through them, too.
  (void)!symlink("/proc/self/fd", "/dev/fd");
  (void)!symlink("/proc/self/fd/0", "/dev/stdin");
  (void)!symlink("/proc/self/fd/1", "/dev/stdout");
  (void)!symlink("/proc/self/fd/2", "/dev/stderr");
  chmod("/dev/console", 0666);
  set_limits();
  return 0;
}

static int staged; // stage 0 set up /dev, /proc, /sys and read the config

// from <linux/random.h>, which a musl tool chain may not have
#define RNDADDENTROPY 0x40085203
#define RNDRESEEDCRNG 0x5207

static int add_entropy(const char *hex) {
  size_t n = strlen(hex) / 2;
  struct {
    int entropy_count, buf_size;
    unsigned char buf[256];
  } info;
  if (n > sizeof(info.buf)) n = sizeof(info.buf);
  for (size_t i = 0; i < n; i++) {
    unsigned v;
    if (sscanf(hex + 2 * i, "%2x", &v) != 1) return fail(CONTROL ": seed: invalid hex");
    info.buf[i] = v;
  }
  info.entropy_count = n * 8;
  info.buf_size = n;
  int fd = open("/dev/urandom", O_WRONLY | O_CLOEXEC);
  if (fd < 0) return fail("open /dev/urandom: %s", errtext(errno));
  // mix the seed of the page in and reseed: the kernel has no other source
  int rc = ioctl(fd, RNDADDENTROPY, &info);
  if (rc == 0) rc = ioctl(fd, RNDRESEEDCRNG, 0);
  int e = errno;
  close(fd);
  if (rc < 0) return fail("RNDADDENTROPY: %s", errtext(e));
  return 0;
}

static int if_up(int s, const char *name) {
  struct ifreq r = {0};
  snprintf(r.ifr_name, IFNAMSIZ, "%s", name);
  if (ioctl(s, SIOCGIFFLAGS, &r) < 0) return fail("%s: SIOCGIFFLAGS: %s", name, errtext(errno));
  r.ifr_flags |= IFF_UP;
  if (ioctl(s, SIOCSIFFLAGS, &r) < 0) return fail("%s: SIOCSIFFLAGS: %s", name, errtext(errno));
  return 0;
}

static void sockaddr_in_set(struct sockaddr *sa, in_addr_t a) {
  struct sockaddr_in *in = (struct sockaddr_in *)sa;
  memset(in, 0, sizeof(*in));
  in->sin_family = AF_INET;
  in->sin_addr.s_addr = a;
}

static int if_addr(int s, const char *name, unsigned long req, in_addr_t a) {
  struct ifreq r = {0};
  snprintf(r.ifr_name, IFNAMSIZ, "%s", name);
  sockaddr_in_set(&r.ifr_addr, a);
  if (ioctl(s, req, &r) < 0) return fail("%s: ioctl %#lx: %s", name, req, errtext(errno));
  return 0;
}

// setup_network does what ip= on the kernel command line did: the address
// of the pod on eth0 (/24) and the default route to the gateway. lo and eth0
// are up since stage 0.
static int setup_network(const char *ip, const char *gateway) {
  int s = socket(AF_INET, SOCK_DGRAM | SOCK_CLOEXEC, 0);
  if (s < 0) return fail("socket: %s", errtext(errno));
  int rc = -1;
  struct in_addr a, gw;
  if (!ip || !*ip) {
    rc = 0;
    goto out;
  }
  if (!inet_aton(ip, &a)) {
    fail("invalid IP %s", ip);
    goto out;
  }
  if (if_addr(s, "eth0", SIOCSIFADDR, a.s_addr) < 0 || if_addr(s, "eth0", SIOCSIFNETMASK, htonl(0xffffff00)) < 0) goto out;
  if (!gateway || !*gateway) {
    rc = 0;
    goto out;
  }
  if (!inet_aton(gateway, &gw)) {
    fail("invalid gateway %s", gateway);
    goto out;
  }
  struct rtentry rt = {0};
  sockaddr_in_set(&rt.rt_dst, INADDR_ANY);
  sockaddr_in_set(&rt.rt_gateway, gw.s_addr);
  sockaddr_in_set(&rt.rt_genmask, INADDR_ANY);
  rt.rt_flags = RTF_UP | RTF_GATEWAY;
  if (ioctl(s, SIOCADDRT, &rt) < 0) {
    fail("add default route: %s", errtext(errno));
    goto out;
  }
  rc = 0;
out:
  close(s);
  return rc;
}

// What the network of the page has by default: an address for the first packet of warm_pod.
#define WARM_IP "192.168.86.100"
#define WARM_GATEWAY "192.168.86.1"

// warm_root is the child of warm_pod: it does what stage0, setup_pod and the
// child of proc_start do for a pod with one container, with mounts of its own,
// and ends as the program of warm_child.
static void warm_root(void) {
  if (unshare(CLONE_NEWNS) < 0) _exit(1);
  // The root is tabfs when the page gave this machine one (the program "warm"
  // is in it then), else a tmpfs.
  if (mount(ROOT_TAG, NEW_ROOT, "tabfs", 0, "index=0") < 0 && mount("tmpfs", NEW_ROOT, "tmpfs", 0, NULL) < 0) _exit(1);
  free(read_file(NEW_ROOT "/warm.json", NULL));
  // the address, the first packet and its answer; then the machine has no address again
  err_msg[0] = 0;
  int s = socket(AF_INET, SOCK_DGRAM | SOCK_CLOEXEC, 0);
  if (setup_network(WARM_IP, WARM_GATEWAY) == 0 && s >= 0) {
    struct sockaddr_in to = {.sin_family = AF_INET, .sin_port = htons(9)};
    struct pollfd pf = {.fd = s, .events = POLLIN};
    char hostname[65];
    inet_aton(WARM_GATEWAY, &to.sin_addr);
    if (connect(s, (struct sockaddr *)&to, sizeof(to)) == 0 && send(s, "", 1, 0) == 1) poll(&pf, 1, 50);
    struct rtentry rt = {0};
    sockaddr_in_set(&rt.rt_dst, INADDR_ANY);
    sockaddr_in_set(&rt.rt_gateway, to.sin_addr.s_addr);
    sockaddr_in_set(&rt.rt_genmask, INADDR_ANY);
    rt.rt_flags = RTF_UP | RTF_GATEWAY;
    ioctl(s, SIOCDELRT, &rt);
    if_addr(s, "eth0", SIOCSIFADDR, INADDR_ANY);
    if (gethostname(hostname, sizeof(hostname)) == 0 && sethostname("warm", 4) == 0) (void)!sethostname(hostname, strlen(hostname));
  }
  if (s >= 0) close(s);
  err_msg[0] = 0;
  static const char *const moves[] = {"/dev", "/proc", "/sys"};
  for (size_t i = 0; i < sizeof(moves) / sizeof(moves[0]); i++) {
    char dir[64];
    snprintf(dir, sizeof(dir), NEW_ROOT "%s", moves[i]);
    mkdir(dir, 0755);
    if (mount(moves[i], dir, NULL, MS_MOVE, NULL) < 0) _exit(1);
  }
  if (chdir(NEW_ROOT) < 0 || mount(".", "/", NULL, MS_MOVE, NULL) < 0 || chroot(".") < 0 || chdir("/") < 0) _exit(1);
  // as mntns_enter: the /proc of the PID namespace
  if (umount2("/proc", MNT_DETACH) < 0 || mount("proc", "/proc", "proc", 0, NULL) < 0) _exit(1);
  int out = open("/dev/console", O_WRONLY | O_CLOEXEC), null = open("/dev/null", O_RDONLY | O_CLOEXEC);
  setsid();
  if (null >= 0) dup2(null, 0);
  if (out >= 0) dup2(out, 1), dup2(out, 2);
  char *argv[] = {"warm", NULL}, *envp[] = {NULL};
  execve("/warm", argv, envp);
  _exit(warm_child());
}

// warm_pod starts a pod as "go" does, in a child: init stays as it is.
static void warm_pod(void) {
  // as pidns_enter and pidns_leave
  int own = open("/proc/self/ns/pid", O_RDONLY | O_CLOEXEC);
  if (own < 0) return;
  int isolated = unshare(CLONE_NEWPID) == 0;
  pid_t pid = fork();
  if (pid == 0) warm_root();
  if (isolated) (void)setns(own, CLONE_NEWPID);
  close(own);
  if (pid <= 0) return;
  // as ns_open, for kubectl exec
  char path[64];
  snprintf(path, sizeof(path), "/proc/%d/ns/mnt", pid);
  int ns = open(path, O_RDONLY | O_CLOEXEC);
  if (ns >= 0) close(ns);
  waitpid(pid, NULL, 0);
}

static void warm(void) {
  for (int i = 0; i < WARM_CHILDREN; i++) {
    pid_t pid = fork();
    if (pid == 0) {
      char *argv[] = {"warm", NULL}, *envp[] = {NULL};
      execve("/init", argv, envp);
      _exit(127);
    }
    if (pid > 0) waitpid(pid, NULL, 0);
  }
  warm_pod();
  report("warmed");
}

static int stage0(void) {
  if (mount_dev_proc_sys() < 0) return -1;
  int tty = open(CONTROL, O_RDWR | O_CLOEXEC);
  if (tty < 0) return fail("open " CONTROL ": %s", errtext(errno));
  // Nobody else needs it. Root in a container could make it the terminal of its
  // session, and the end of that session would hang it up for init, too.
  unlink(CONTROL);
  struct termios t;
  if (tcgetattr(tty, &t) == 0) {
    t.c_lflag &= ~(ECHO | ECHONL);
    tcsetattr(tty, TCSANOW, &t);
  }
  control = tty;
  // The devices come up here, before "go": the address comes with the pod.
  int s = socket(AF_INET, SOCK_DGRAM | SOCK_CLOEXEC, 0);
  if (s < 0) return fail("socket: %s", errtext(errno));
  int up = if_up(s, "lo") < 0 || if_up(s, "eth0") < 0 ? -1 : 0;
  close(s);
  if (up < 0) return -1;
  report("ready");
  char line[1024];
  size_t n = 0;
  for (;;) {
    ssize_t r = read(tty, line + n, sizeof(line) - 1 - n);
    if (r < 0 && errno == EINTR) continue;
    if (r <= 0) return fail("read " CONTROL ": %s", r < 0 ? errtext(errno) : "EOF");
    n += r;
    if (n >= 5 && !memcmp(line, "warm\n", 5)) {
      // a VM that the page throws away: see warm
      warm();
      n = 0;
      continue;
    }
    if (memchr(line, '\n', n) || n == sizeof(line) - 1) break;
  }
  line[n] = 0;
  long long ms;
  char seed[600];
  if (sscanf(line, "go %lld %599s", &ms, seed) != 2) return fail(CONTROL ": unexpected \"%s\"", line);
  struct timeval tv = {.tv_sec = ms / 1000, .tv_usec = (ms % 1000) * 1000};
  if (settimeofday(&tv, NULL) < 0) return fail("settimeofday: %s", errtext(errno));
  if (add_entropy(seed) < 0) return -1;

  mkdir(NEW_ROOT, 0755);
  // tabfs: the metadata of the image is in the kernel, only file data comes
  // from the host
  if (mount(ROOT_TAG, NEW_ROOT, "tabfs", 0, "index=0") < 0) return fail("mount tabfs: %s", errtext(errno));
  if (load_config(NEW_ROOT "/.tabernetes/config.json") < 0) return -1;
  if (setup_network(pod.ip, pod.gateway) < 0) return -1;
  // /dev (with /dev/pts and /dev/shm), /proc and /sys move into the root of
  // the pod
  static const char *const moves[] = {"/dev", "/proc", "/sys"};
  for (size_t i = 0; i < sizeof(moves) / sizeof(moves[0]); i++) {
    char dir[64];
    snprintf(dir, sizeof(dir), NEW_ROOT "%s", moves[i]);
    mkdir(dir, 0755);
    if (mount(moves[i], dir, NULL, MS_MOVE, NULL) < 0) return fail("move %s: %s", moves[i], errtext(errno));
  }
  staged = 1;
  // what switch_root does; the initramfs keeps only this program
  if (chdir(NEW_ROOT) < 0) return fail("chdir: %s", errtext(errno));
  if (mount(".", "/", NULL, MS_MOVE, NULL) < 0) return fail("move the root: %s", errtext(errno));
  if (chroot(".") < 0) return fail("chroot: %s", errtext(errno));
  if (chdir("/") < 0) return fail("chdir: %s", errtext(errno));
  return 0;
}

// ---- the pod ----

// set_sysctl sets "name=value". Like runc, it takes the name with dots; a
// slash in it stands for a dot in the name of a file.
static int set_sysctl(const char *s) {
  char path[256];
  const char *value = strchr(s, '=');
  if (!value) return fail("sysctl %s has no value", s);
  snprintf(path, sizeof(path), "/proc/sys/%.*s", (int)(value - s), s);
  for (char *p = path + strlen("/proc/sys/"); *p; p++) *p = *p == '.' ? '/' : *p == '/' ? '.' : *p;
  int f = open(path, O_WRONLY | O_CLOEXEC);
  if (f < 0) return fail("open %s: %s", path, errtext(errno));
  value++;
  ssize_t n = write(f, value, strlen(value));
  int e = errno;
  close(f);
  return n < 0 ? fail("write %s: %s", path, errtext(e)) : 0;
}

static int set_memory(int64_t bytes) {
  char s[64];
  snprintf(s, sizeof(s), "vm.ram_limit=%lld", (long long)bytes);
  return set_sysctl(s);
}

static int setup_pod(void) {
  if (test_config) return load_config(test_config);
  if (!staged && mount_dev_proc_sys() < 0) return -1;
  console = open("/dev/console", O_WRONLY | O_CLOEXEC);
  if (console < 0) return fail("open /dev/console: %s", errtext(errno));
  // The log has what the container wrote: a line must not end with \r\n.
  struct termios t;
  if (tcgetattr(console, &t) == 0) {
    t.c_oflag &= ~OPOST;
    tcsetattr(console, TCSANOW, &t);
  }
  dup2(console, 1);
  dup2(console, 2);
  if (!staged && load_config("/.tabernetes/config.json") < 0) return -1;
  if (pod.memory && set_memory(pod.memory) < 0) return -1; // before the tmpfs, which take half of it

  // what the kubelet does for every pod; /etc/hosts and /etc/resolv.conf
  // come from the page (ctab/podworker.ts)
  if (pod.hostname && *pod.hostname) (void)!sethostname(pod.hostname, strlen(pod.hostname));
  for (int i = 0; i < pod.sysctls.n; i++)
    if (set_sysctl(pod.sysctls.v[i]) < 0) return -1;
  if (pod.gateway && *pod.gateway) {
    // The network of the page learns the MAC of eth0 from the first packet:
    // send one, so that port-forward finds the pod.
    int u = socket(AF_INET, SOCK_DGRAM | SOCK_CLOEXEC, 0);
    struct sockaddr_in to = {.sin_family = AF_INET, .sin_port = htons(9)};
    if (u >= 0 && inet_aton(pod.gateway, &to.sin_addr)) sendto(u, "", 1, 0, (struct sockaddr *)&to, sizeof(to));
    if (u >= 0) close(u);
  }
  for (int i = 0; i < pod.nfs; i++)
    if (mount_host(pod.fs[i].path, pod.fs[i].options) < 0) return -1;
  // emptyDir volumes with medium Memory
  for (int i = 0; i < pod.ntmpfs; i++) {
    mkdir_p(pod.tmpfs[i].path);
    if (mount("tmpfs", pod.tmpfs[i].path, "tmpfs", MS_NOSUID | MS_NODEV, pod.tmpfs[i].options) < 0)
      return fail("mount tmpfs %s: %s", pod.tmpfs[i].path, errtext(errno));
  }
  return 0;
}

static int start_exec_server(void) {
  listener = socket(AF_INET, SOCK_STREAM | SOCK_NONBLOCK | SOCK_CLOEXEC, 0);
  if (listener < 0) return -1;
  int one = 1;
  setsockopt(listener, SOL_SOCKET, SO_REUSEADDR, &one, sizeof(one));
  struct sockaddr_in a = {.sin_family = AF_INET, .sin_port = htons(exec_port), .sin_addr.s_addr = htonl(INADDR_ANY)};
  if (bind(listener, (struct sockaddr *)&a, sizeof(a)) < 0 || listen(listener, 16) < 0) {
    dprintf(2, "tabernetes init: kubectl exec: %s\n", errtext(errno));
    close(listener);
    listener = -1;
    return -1;
  }
  return 0;
}

int main(int argc, char **argv) {
  // SIGCHLD comes through a signalfd, the others are not for PID 1
  sigset_t set;
  sigemptyset(&set);
  sigaddset(&set, SIGCHLD);
  sigprocmask(SIG_BLOCK, &set, NULL);
  signal(SIGPIPE, SIG_IGN);
  sigfd = signalfd(-1, &set, SFD_NONBLOCK | SFD_CLOEXEC);

  int ok = 0;
  test_config = getenv("TABERNETES_INIT_TEST");
  if (test_config) {
    const char *port = getenv("TABERNETES_INIT_PORT");
    if (port) exec_port = atoi(port);
    control = dup(1);
    control_in = 0; // the tests send the commands on stdin
    ok = 1;
  } else if (argv[0] && !strcmp(argv[0], "warm")) return warm_child();
  else if (argc > 1 && !strcmp(argv[1], WARM_SCRIPT)) return 0;
  else if (getpid() == 1 && !strcmp(argv[0], "/init")) ok = stage0() == 0;
  else {
    control = open(CONTROL, O_RDWR | O_CLOEXEC);
    ok = 1;
  }
  if (control_in < 0) control_in = control;
  if (control_in >= 0) nonblock(control_in);
  if (ok) ok = setup_pod() == 0;
  if (!ok) {
    // The pod cannot run: the page tells it as an error of every container.
    if (control >= 0) report("fail %s", err_msg);
    else dprintf(2, "tabernetes init: %s\n", err_msg);
  } else {
    // The server goes up first: kubectl exec may come as soon as one
    // container started.
    start_exec_server();
    for (int i = 0; i < pod.start.n; i++) ctr_start(atoi(pod.start.v[i]));
  }
  // The page ends the VM. PID 1 must not exit: the kernel panics.
  loop();
  return 0;
}
