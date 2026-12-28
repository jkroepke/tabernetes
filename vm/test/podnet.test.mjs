// The network between two pods (host/flows.mjs) with real kernels: UDP, TCP and ping to the
// other pod and through a Service, as the page connects them (web/src/vmworker.js and
// k8s/tabernetes/clusternet.go, which this file stands in for).
// Needs IMAGES (alpine of test/pull.sh), INIT, UDPTEST and NETTEST (test/user/udptest.c and nettest.c,
// static, arm64).
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import test, { afterEach } from "node:test";
import { loadImage, tabfsRoot } from "./image.mjs";
import { startPod, podConfig, podFiles, PATH } from "./pod.mjs";
import { cpus, dist, kernel as loadKernel } from "./smp.mjs";
import { HOST, UDP, checksum } from "../host/flows.mjs";

const env = process.env;
const skip = !env.IMAGES || !env.UDPTEST || !env.NETTEST ? "IMAGES, UDPTEST or NETTEST is not set" : false;
const kernel = skip ? null : await loadKernel();
const image = skip ? null : loadImage(path.join(env.IMAGES, "alpine"));
const GATEWAY = "10.244.0.1", A = "10.244.0.2", B = "10.244.0.3", SERVICE = "10.96.0.20", SELF = "10.96.0.21";
const services = { [`${SERVICE}:53/UDP`]: [B, 7000], [`${SERVICE}:80/TCP`]: [B, 8080], [`${SELF}:53/UDP`]: [A, 7000], [`${SELF}:80/TCP`]: [A, 8080] };

// waits until something listens on port 8080
const LISTENS = "until grep -q ':1F90 .* 0A ' /proc/net/tcp*; do sleep 0.01; done";

const running = new Set();
afterEach(() => { for (const p of running) p.vm.halt(); running.clear(); });

async function pod(ip, script) {
  const conf = podConfig({ args: ["/bin/sh", "-c", script], env: [PATH], ip, gateway: GATEWAY });
  const files = { ...podFiles(conf), "bin/udptest": fs.readFileSync(env.UDPTEST), "bin/nettest": fs.readFileSync(env.NETTEST) };
  const root = tabfsRoot(image, files);
  let out = "";
  const p = await startPod({ kernel, init: fs.readFileSync(env.INIT ?? path.join(dist, "init")), tabfs: root, ip, gateway: GATEWAY, log: (t) => { out += t; if (env.SHOW) process.stdout.write(`${ip} ${t}`); } });
  running.add(p);
  p.ip = ip;
  p.out = () => out.replaceAll("\r", "");
  p.sees = async (re, ms = 30000) => {
    for (const end = performance.now() + ms; ; await new Promise((r) => setTimeout(r, 5))) {
      const m = p.out().match(re);
      if (m) return m;
      if (performance.now() > end) throw new Error(`${ip} did not print ${re}:\n${out}`);
    }
  };
  return p;
}

// connects the pods: what Go decides, a few ms later
function cluster(...pods) {
  const asked = [];
  const by = new Map(pods.map((p) => [p.ip, p]));
  // the way from a to b, as over a MessagePort: later, and in another buffer
  const links = new Map();
  const link = (a, b) => {
    if (a === b) return null;
    const id = `${a.ip} ${b.ip}`;
    if (!links.has(id)) links.set(id, (f) => setImmediate(() => b.network.flows.receive(f, link(b, a))));
    return links.get(id);
  };
  const decide = (from, flow, proto) => {
    asked.push(`${from.ip} ${flow.ip}:${flow.port}/${proto}${flow.via ? ` via ${flow.via}` : ""}`);
    setTimeout(() => {
      const [ip, port] = flow.ip.startsWith("10.96.") ? services[`${flow.ip}:${flow.port}/${proto}`] ?? [] : [flow.ip, flow.port];
      if (!ip) flow.reset();
      else if (!by.has(ip)) flow.reset(HOST);
      else flow.forward(ip, port, link(from, by.get(ip)));
    }, 3);
    return true;
  };
  for (const p of pods) {
    const cluster = (ip) => /^10\.(244|96)\./.test(ip) && ip !== GATEWAY;
    p.network.claimTCP = (c) => cluster(c.ip.join(".")) && decide(p, { ip: c.ip.join("."), port: c.port, forward: (...a) => c.forward(...a), reset: (code) => c.reset(code) }, "TCP");
    p.network.claimFlow = (f) => cluster(f.ip) && decide(p, f, f.proto === UDP ? "UDP" : "ICMP");
  }
  return { asked, gone: (p) => { for (const o of pods) if (o !== p) o.network.flows.unlink(link(o, p)); } };
}

// an IP packet as another kernel makes it: the checksum of UDP is not right yet
function datagram(from, port, to, toPort) {
  const b = new Uint8Array(33), v = new DataView(b.buffer);
  b.set([0x45, 0, 0, b.length, 0, 0, 0, 0, 64, UDP]);
  b.set([...from.split("."), ...to.split(".")].map(Number), 12);
  v.setUint16(10, checksum(b, 0, 20));
  v.setUint16(20, port);
  v.setUint16(22, toPort);
  v.setUint16(24, 13);
  v.setUint16(26, 0x1234);
  b.set(new TextEncoder().encode("hello"), 28);
  return b;
}

test("UDP: pod to pod and through a Service", { skip }, async () => {
  const [a, b] = await Promise.all([pod(A, `udptest client ${B} ${SERVICE}`), pod(B, "udptest serve")]);
  const { asked } = cluster(a, b);
  await b.go();
  await b.sees(/serving/);
  await a.go();
  await a.sees(/done|halt/);
  const lines = a.out().trim().split("\n");
  console.log(lines.filter((l) => l.startsWith("round trip")).join());
  assert.deepEqual(lines.filter((l) => l.startsWith("FAIL")), []);
  assert.equal(lines.filter((l) => l.startsWith("ok ")).length, 16);
  await b.sees(/called: welcome/);
  // one decision per flow, not one per packet
  assert.ok(asked.length < 250, `${asked.length} questions`);
});

test("TCP: the kernels of two pods talk to each other", { skip }, async () => {
  const size = 40 << 20;
  const [a, b] = await Promise.all([
    pod(A, `
echo hi | nc ${B} 8079; echo "answer=$?"
nc -w 5 ${SERVICE} 80 < /dev/null | md5sum
head -c ${size} /dev/zero | nc ${B} 8081; echo "up=$?"
wget -T 5 http://${B}:81/; echo "closed=$?"
wget -T 5 http://10.244.0.99/; echo "nobody=$?"
ping -c 2 -W 2 ${B} | tail -n 2; ping -c 1 -W 1 10.244.0.99 > /dev/null; echo "ping=$?"
echo asleep
nc ${B} 8082 < /dev/zero > /dev/null; echo "broken=$?"`),
    pod(B, `
nc -l -p 8079 -e /bin/sh -c 'read x; echo "got $x"' &
{ head -c ${size} /dev/zero | nc -l -p 8080; echo served; } &
nc -l -p 8081 | md5sum &
nc -l -p 8082 > /dev/null &
until [ "$(cat /proc/net/tcp* | grep -cE ':1F(8F|9[0-2]) .* 0A ')" = 4 ]; do sleep 0.01; done
echo ready
wait`),
  ]);
  const { gone } = cluster(a, b);
  await b.go();
  await b.sees(/ready/);
  await a.go();
  await a.sees(/asleep/);
  const out = a.out();
  assert.match(out, /got hi\nanswer=0/);
  assert.match(out, /up=0/);
  assert.match(out, /10\.244\.0\.3\): Connection refused/);
  assert.match(out, /closed=1/);
  assert.match(out, /nobody=1/);
  assert.match(out, /10\.244\.0\.99\): (Host is unreachable|No route to host)/);
  assert.match(out, /2 packets transmitted, 2 packets received[^]*ping=1/);
  const sums = [out.match(/([0-9a-f]{32})/)[1], (await b.sees(/served\n([0-9a-f]{32})/))[1]];
  const md5 = createHash("md5").update(Buffer.alloc(size)).digest("hex");
  assert.deepEqual(sums, [md5, md5]);
  // the other pod ends without a word: its connections break
  await new Promise((r) => setTimeout(r, 300));
  b.vm.halt();
  gone(b);
  await a.sees(/broken=1/, 5000);
});

test("TCP: what the kernel drops goes out again", { skip }, async () => {
  const a = await pod(A, `nc -l -p 8080 -e md5sum & ${LISTENS}; echo ready; wait`);
  await a.go();
  await a.sees(/ready/);
  // as a firewall rule or conntrack: the first segment with data and the first FIN are lost
  const lose = [(f) => f.length > 1000, (f) => f[47] & 1], { deliver } = a.network;
  a.network.deliver = (f) => { const i = lose.findIndex((is) => is(f)); if (i < 0) deliver(f); else lose.splice(i, 1); };
  const data = Uint8Array.from({ length: 300000 }, (_, i) => i * 7 + (i >> 8)), c = a.network.connect(8080);
  let got = "";
  c.on("data", (d) => { got += Buffer.from(d); });
  c.on("connect", () => { c.write(data); c.close(); });
  await new Promise((resolve, reject) => { c.on("shutdown", resolve); c.on("close", () => reject(new Error("reset"))); });
  assert.deepEqual([lose.length, got.slice(0, 32)], [0, createHash("md5").update(data).digest("hex")]);
});

// what runs after it runs on CPU 1, and the network card is at CPU 0
const ON_CPU_1 = "mkdir /c && mount -t cgroup2 c /c && echo +cpuset > /c/cgroup.subtree_control && mkdir /c/1 && echo 1 > /c/1/cpuset.cpus && echo $$ > /c/1/cgroup.procs || exit";
// CPU 0 takes 1 ms after it has looked for interrupts: what CPU 1 does comes in between
function slowSleep(t) {
  const { load } = Atomics;
  t.mock.method(Atomics, "load", (array, at) => {
    const value = load(array, at);
    if (array.length > 4) for (const end = performance.now() + 1; performance.now() < end;);
    return value;
  });
}

test("another CPU sends while CPU 0 goes to sleep: the answer wakes it", { skip: skip || (cpus < 2 && "one CPU") }, async (t) => {
  const a = await pod(A, `${ON_CPU_1}
nc -l -p 8080 -e sh -c 'while read x; do echo $x; done' & ${LISTENS}; echo ready; wait`);
  await a.go();
  await a.sees(/ready/);
  slowSleep(t);
  const took = [], c = a.network.connect(8080);
  await new Promise((resolve) => {
    let start;
    const next = () => { start = performance.now(); c.write(Buffer.from("hello\n")); };
    c.on("connect", next);
    c.on("data", () => {
      took.push(Math.round(performance.now() - start));
      if (took.length < 50) next(); else resolve();
    });
  });
  // an answer that did not wake it waited for a timer, most often for one of 40 ms
  assert.ok(took.filter((ms) => ms > 30).length < 5, `ms: ${took}`);
});

test("another CPU sends while CPU 0 goes to sleep: what the page puts off is not forgotten", { skip: skip || (cpus < 2 && "one CPU") }, async (t) => {
  const a = await pod(A, `${ON_CPU_1}
udptest serve & until grep -q :1B58 /proc/net/udp; do sleep 0.01; done; echo ready; wait`);
  await a.go();
  await a.sees(/ready/);
  slowSleep(t);
  const took = [];
  await new Promise((resolve) => {
    let start;
    const next = () => { start = performance.now(); a.network.inject(datagram(B, 7, A, 7000)); };
    // as the link to another pod in a large transfer (web/src/links.js)
    const link = () => a.network.defer(() => {
      took.push(Math.round(performance.now() - start));
      if (took.length < 100) next(); else resolve();
    });
    a.network.claimFlow = (flow) => { flow.forward(flow.ip, flow.port, link); return true; };
    next();
  });
  // before, 4 of 50 waited for a timer, up to 0.9 s
  assert.ok(took.filter((ms) => ms > 50).length < 3, `ms: ${took}`);
});

test("eth0 is up, and says when a datagram went out", { skip }, async () => {
  const a = await pod(A, `cat /sys/class/net/eth0/operstate; nettest txtime ${GATEWAY}
ip link set eth0 down; ip link set eth0 address 02:01:02:03:04:05; ip link set eth0 up; cat /sys/class/net/eth0/operstate
ping -c 1 -W 2 ${GATEWAY}; echo end`);
  await a.go();
  await a.sees(/end/);
  assert.match(a.out(), /up\ntxtime ok\nup\n[^]* 1 packets received/);
});

test("nobody reads what a program sends: it ends", { skip }, async () => {
  const a = await pod(A, `(yes | nc -l -p 8080; echo over) & ${LISTENS}; echo ready; wait`);
  await a.go();
  await a.sees(/ready/);
  const c = a.network.connect(8080);
  await new Promise((r) => { c.on("data", r); });
  c.pause();
  await new Promise((r) => { setTimeout(r, 50); });
  c.end();
  await a.sees(/over/, 5000);
});

test("a node passes packets on to its pods and to other nodes", { skip: skip || (!cpus && "the kernel of a pod is no router") }, async () => {
  const POD = "10.99.0.5", size = 8 << 20;
  // B has a pod behind it with the MTU of flannel, and a program that takes packets, as a VPN has it
  const [a, b] = await Promise.all([
    pod(A, `head -c ${size} /dev/zero | nc -w 10 ${POD} 80; echo "sent=$?"`),
    pod(B, `
echo 1 > /proc/sys/net/ipv4/ip_forward
nettest tun 10.98.0.1 & sleep 0.2
ip link add type veth; unshare -n sleep 1000 & P=$!; sleep 0.2
ip link set veth1 netns $P; ip link set veth0 mtu 1450 up; ip addr add 10.99.0.1/24 dev veth0
nsenter -t $P -n sh -c 'ip link set veth1 mtu 1450 up; ip addr add ${POD}/24 dev veth1; ip route add default via 10.99.0.1
ping -c 1 -W 2 -s 1450 ${GATEWAY}; echo pinged; nc -l -p 80 | wc -c'`),
  ]);
  // the switch between the nodes (nodeNetwork in web/src/vmworker.js)
  for (const [from, to] of [[a, b], [b, a]]) {
    from.network.claimIP = (packet, ip) => {
      if (ip.join(".") === GATEWAY) return false;
      const copy = packet.slice();
      setImmediate(() => to.network.inject(copy));
      return true;
    };
  }
  await b.go();
  await b.sees(/pinged/);
  assert.match(b.out(), / 1 packets received/);
  // a connection of the page, and a datagram of another pod
  b.network.connect(80, undefined, "10.98.0.5");
  b.network.inject(datagram(A, 5000, "10.98.0.5", 53));
  await b.sees(/tun UDP/);
  assert.match(b.out(), /tun TCP: \d+ bytes, checksum ok/);
  assert.match(b.out(), /tun UDP: 33 bytes, checksum ok/);
  // the segments fit the MTU of the pod
  await a.go();
  await a.sees(/sent=0/, 10000);
  await b.sees(new RegExp(`^${size}$`, "m"), 5000);
});

test("a pod reaches itself through its Service", { skip }, async () => {
  const a = await pod(A, `
udptest serve > /dev/null &
nc -l -p 8080 -e /bin/sh -c 'echo "tcp ok"' &
sleep 0.2
echo who | tr -d '\\n' | nc -u -w 1 ${SELF} 53; echo
nc -w 2 ${SELF} 80 < /dev/null
echo end`);
  cluster(a);
  await a.go();
  await a.sees(/end/);
  assert.match(a.out(), /10\.244\.0\.1:\d+\n/);
  assert.match(a.out(), /tcp ok/);
});
