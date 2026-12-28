// What eth0 (drivers/net/wasm_net.c) tells a program, for test/podnet.test.mjs.
//   nettest txtime <IP>   sends a datagram and waits for the time stamp of the kernel: "txtime ok" or "txtime none"
//   nettest tun <IP>      a TUN device tun0 with this address: tells for each packet of TCP or UDP that the
//                         kernel passes on to it whether its checksum is right
// Static, arm64:
//   aarch64-linux-gnu-gcc -O2 -static -o nettest nettest.c
#include <arpa/inet.h>
#include <fcntl.h>
#include <linux/if_tun.h>
#include <linux/net_tstamp.h>
#include <net/if.h>
#include <poll.h>
#include <stdio.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/sysmacros.h>
#include <unistd.h>

static int txtime(const char *ip) {
  int s = socket(AF_INET, SOCK_DGRAM, 0), on = SOF_TIMESTAMPING_TX_SOFTWARE | SOF_TIMESTAMPING_SOFTWARE;
  struct sockaddr_in to = { .sin_family = AF_INET, .sin_port = htons(9) };
  struct pollfd p = { .fd = s };
  inet_pton(AF_INET, ip, &to.sin_addr);
  if (setsockopt(s, SOL_SOCKET, SO_TIMESTAMPING, &on, sizeof on)) perror("SO_TIMESTAMPING");
  sendto(s, "hello", 5, 0, (void *)&to, sizeof to);
  // it is in the error queue of the socket
  printf("txtime %s\n", poll(&p, 1, 1000) == 1 && p.revents & POLLERR ? "ok" : "none");
  return 0;
}

static unsigned sum(const unsigned char *b, int n) {
  unsigned s = 0;
  for (int i = 0; i < n; i++) s += i & 1 ? b[i] : b[i] << 8;
  return s;
}

static int tun(const char *ip) {
  struct ifreq r = { .ifr_name = "tun0", .ifr_flags = IFF_TUN | IFF_NO_PI };
  struct sockaddr_in *a = (void *)&r.ifr_addr;
  int s = socket(AF_INET, SOCK_DGRAM, 0), t, n;
  unsigned char b[65536];
  mknod("/dev/tun", S_IFCHR | 0600, makedev(10, 200));
  if ((t = open("/dev/tun", O_RDWR)) < 0 || ioctl(t, TUNSETIFF, &r)) { perror("tun"); return 1; }
  a->sin_family = AF_INET;
  inet_pton(AF_INET, ip, &a->sin_addr);
  if (ioctl(s, SIOCSIFADDR, &r)) perror("address");
  inet_pton(AF_INET, "255.255.255.0", &a->sin_addr);
  if (ioctl(s, SIOCSIFNETMASK, &r)) perror("mask");
  r.ifr_flags = IFF_UP;
  if (ioctl(s, SIOCSIFFLAGS, &r)) perror("up");
  puts("tun ready");
  while ((n = read(t, b, sizeof b)) > 0) {
    int h = (b[0] & 15) * 4;
    if (b[0] >> 4 != 4 || (b[9] != IPPROTO_TCP && b[9] != IPPROTO_UDP)) continue;
    unsigned all = sum(b + 12, 8) + b[9] + n - h + sum(b + h, n - h);
    while (all >> 16) all = (all & 0xffff) + (all >> 16);
    printf("tun %s: %d bytes, checksum %s\n", b[9] == IPPROTO_TCP ? "TCP" : "UDP", n, all == 0xffff ? "ok" : "wrong");
  }
  return 0;
}

int main(int argc, char **argv) {
  setvbuf(stdout, NULL, _IONBF, 0);
  if (argc == 3 && !strcmp(argv[1], "txtime")) return txtime(argv[2]);
  if (argc == 3 && !strcmp(argv[1], "tun")) return tun(argv[2]);
  return 2;
}
