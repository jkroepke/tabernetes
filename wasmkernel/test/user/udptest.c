// UDP between two pods, for test/podnet.test.mjs.
//   udptest serve                       an echo server on UDP port 7000
//   udptest client <pod IP> <Service>   what a client may expect of a cluster, each check one
//                                       line: "ok <name>" or "FAIL <name> ..."
// The Service has the server behind port 53, and no endpoint behind port 54. Static, arm64:
//   aarch64-linux-gnu-gcc -O2 -static -o udptest udptest.c
#define _GNU_SOURCE
#include <arpa/inet.h>
#include <errno.h>
#include <netinet/ip_icmp.h>
#include <poll.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <time.h>
#include <unistd.h>

#define PORT 7000

static void check(int ok, const char *name, const char *fmt, ...) {
  va_list ap;
  printf("%s %s", ok ? "ok" : "FAIL", name);
  if (!ok) { printf(" "); va_start(ap, fmt); vprintf(fmt, ap); va_end(ap); }
  printf("\n");
  fflush(stdout);
}

static struct sockaddr_in addr(const char *ip, int port) {
  struct sockaddr_in a = { .sin_family = AF_INET, .sin_port = htons(port) };
  inet_pton(AF_INET, ip, &a.sin_addr);
  return a;
}

static const char *text(const struct sockaddr_in *a) {
  static char b[2][32];
  static int i;
  i = !i;
  snprintf(b[i], sizeof b[i], "%s:%d", inet_ntoa(a->sin_addr), ntohs(a->sin_port));
  return b[i];
}

static int udp(int port) {
  int s = socket(AF_INET, SOCK_DGRAM | SOCK_CLOEXEC, 0), big = 1 << 20;
  setsockopt(s, SOL_SOCKET, SO_RCVBUF, &big, sizeof big);
  struct sockaddr_in a = addr("0.0.0.0", port);
  if (port && bind(s, (struct sockaddr *)&a, sizeof a) < 0) { perror("bind"); exit(1); }
  return s;
}

// what comes within ms: the size or -errno, -ETIMEDOUT for nothing
static int take(int s, void *b, int size, struct sockaddr_in *from, int ms) {
  struct pollfd p = { s, POLLIN, 0 };
  if (poll(&p, 1, ms) <= 0) return -ETIMEDOUT;
  socklen_t l = sizeof *from;
  int n = recvfrom(s, b, size, 0, (struct sockaddr *)from, from ? &l : NULL);
  return n < 0 ? -errno : n;
}

static char buf[65536], got[65536];

// "who": the address of the client as the server sees it; "call <port>": a datagram from a
// new socket to that port of the client; everything else comes back
static void serve(void) {
  int s = udp(PORT);
  puts("serving");
  fflush(stdout);
  for (;;) {
    struct sockaddr_in from;
    int n = take(s, buf, sizeof buf - 1, &from, -1);
    if (n < 0) continue;
    buf[n] = 0;
    if (!strcmp(buf, "who")) n = sprintf(buf, "%s", text(&from));
    if (!strncmp(buf, "call ", 5)) {
      int c = udp(0);
      from.sin_port = htons(atoi(buf + 5));
      if (connect(c, (struct sockaddr *)&from, sizeof from) || send(c, "it is me", 8, 0) != 8) perror("call");
      n = take(c, got, sizeof got, NULL, 2000);
      printf("called: %.*s\n", n > 0 ? n : 0, got);
      fflush(stdout);
      close(c);
      continue;
    }
    if (sendto(s, buf, n, 0, (struct sockaddr *)&from, sizeof from) != n) perror("sendto");
  }
}

static int ask(int s, struct sockaddr_in *to, const char *q, char *a, struct sockaddr_in *from) {
  sendto(s, q, strlen(q), 0, (struct sockaddr *)to, sizeof *to);
  int n = take(s, a, 256, from, 5000);
  a[n > 0 ? n : 0] = 0;
  return n;
}

static void client(const char *pod, const char *svc) {
  struct sockaddr_in to[2] = { addr(pod, PORT), addr(svc, 53) }, from, me;
  const char *what[2] = { "pod IP", "Service" };
  char name[64], a[256];
  socklen_t l;

  for (int i = 0; i < 2; i++) {
    int s = udp(0);
    int n = ask(s, &to[i], "hello", a, &from);
    snprintf(name, sizeof name, "%s: the answer comes from the address that was asked", what[i]);
    check(n == 5 && !strcmp(a, "hello") && !memcmp(&from.sin_addr, &to[i].sin_addr, 4) && from.sin_port == to[i].sin_port, name, "%d %s from %s", n, a, text(&from));
    l = sizeof me;
    getsockname(s, (struct sockaddr *)&me, &l);
    n = ask(s, &to[i], "who", a, &from);
    snprintf(name, sizeof name, "%s: the server sees the address and port of the client", what[i]);
    check(n > 0 && strncmp(a, "10.244.0.2:", 11) == 0 && atoi(a + 11) == ntohs(me.sin_port), name, "%s, not port %d", a, ntohs(me.sin_port));
    close(s);

    // sizes around the MTU, and the largest one
    static const int sizes[] = { 0, 1, 1472, 1473, 2952, 2953, 9000, 65507 };
    s = udp(0);
    connect(s, (struct sockaddr *)&to[i], sizeof to[i]);
    snprintf(name, sizeof name, "%s: datagrams up to 65507 bytes", what[i]);
    int ok = 1, bad = 0;
    for (unsigned j = 0; ok && j < sizeof sizes / sizeof *sizes; j++) {
      bad = sizes[j];
      for (int k = 0; k < bad; k++) buf[k] = k * 7 + j;
      ok = send(s, buf, bad, 0) == bad && (n = take(s, got, sizeof got, NULL, 5000)) == bad && !memcmp(buf, got, bad);
    }
    check(ok, name, "size %d: %d %s", bad, n, n < 0 ? strerror(-n) : "");
    close(s);
  }

  // one socket for both ways to the same server: the answers do not mix
  int s = udp(0), n = 0;
  for (int i = 0; i < 6; i++) {
    n = ask(s, &to[i % 2], i % 2 ? "service" : "pod", a, &from);
    if (n < 0 || strcmp(a, i % 2 ? "service" : "pod") || from.sin_port != to[i % 2].sin_port) break;
    n = 0;
  }
  check(n == 0, "one socket, to the pod and to its Service", "%s from %s", a, text(&from));
  close(s);

  // nothing listens: ECONNREFUSED on a connected socket
  struct { const char *name; struct sockaddr_in to; } closed[] = {
    { "a closed port of the pod", addr(pod, 7999) },
    { "a closed port behind the Service", addr(svc, 55) },
    { "a Service without endpoints", addr(svc, 54) },
  };
  for (int i = 0; i < 3; i++) {
    s = udp(0);
    connect(s, (struct sockaddr *)&closed[i].to, sizeof from);
    send(s, "x", 1, 0);
    n = take(s, a, sizeof a, NULL, 5000);
    check(n == -ECONNREFUSED, closed[i].name, "%d %s", n, n < 0 ? strerror(-n) : "");
    n = send(s, "x", 1, 0);
    n = take(s, a, sizeof a, NULL, 5000);
    check(n == -ECONNREFUSED, closed[i].name, "again: %d %s", n, n < 0 ? strerror(-n) : "");
    close(s);
  }

  // the server starts a conversation of its own
  int mine = udp(6000);
  s = udp(0);
  sendto(s, "call 6000", 9, 0, (struct sockaddr *)&to[1], sizeof to[1]);
  n = take(mine, a, sizeof a, &from, 5000);
  check(n == 8 && !memcmp(a, "it is me", 8) && !memcmp(&from.sin_addr, &to[0].sin_addr, 4) && ntohs(from.sin_port) != PORT, "the server calls back from a new port", "%d from %s", n, text(&from));
  if (n > 0) sendto(mine, "welcome", 7, 0, (struct sockaddr *)&from, sizeof from);
  close(s);

  // many sockets at once
  int socks[200], answers = 0;
  for (int i = 0; i < 200; i++) {
    socks[i] = udp(0);
    n = sprintf(a, "socket %d", i);
    sendto(socks[i], a, n, 0, (struct sockaddr *)&to[1], sizeof to[1]);
  }
  for (int i = 0; i < 200; i++) {
    char want[32];
    n = take(socks[i], a, sizeof a - 1, &from, 5000);
    a[n > 0 ? n : 0] = 0;
    sprintf(want, "socket %d", i);
    answers += !strcmp(a, want);
    close(socks[i]);
  }
  check(answers == 200, "200 sockets", "%d answers", answers);

  // datagrams per second, one after the other
  struct timespec t0, t1;
  s = udp(0);
  connect(s, (struct sockaddr *)&to[1], sizeof to[1]);
  clock_gettime(CLOCK_MONOTONIC, &t0);
  for (int i = 0; i < 1000; i++) {
    send(s, "ping", 4, 0);
    if ((n = take(s, a, sizeof a, NULL, 5000)) != 4) break;
  }
  clock_gettime(CLOCK_MONOTONIC, &t1);
  check(n == 4, "1000 round trips", "%d", n);
  printf("round trip %.0f us\n", ((t1.tv_sec - t0.tv_sec) * 1e6 + (t1.tv_nsec - t0.tv_nsec) / 1e3) / 1000);
  puts("done");
  fflush(stdout);
}

int main(int c, char **v) {
  if (c == 2 && !strcmp(v[1], "serve")) serve();
  else if (c == 4 && !strcmp(v[1], "client")) client(v[2], v[3]);
  else return 2;
}
