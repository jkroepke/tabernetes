#!/usr/bin/env node
// The network of a pod on the wasm kernel (drivers/net/wasm_net.c, host/net.mjs, the fetch
// adapter of v86) with the hooks that tabernetes uses for the cluster network:
//   out      the pod asks a name outside (DNS of the adapter, HTTP through fetch())
//   dns      dns_resolver answers a name of the cluster
//   claim    claim_tcp takes a connection to a ClusterIP, the host answers on it
//   arp      arp_subnet: a neighbour of the subnet answers ping
//   connect  the host connects to a port of the pod from another address (connect(port, src_ip))
//   down/up  4 MiB from the pod and to the pod (md5 compared), MB/s
// Environment as pod-bench.mjs (ARCH, IMAGES, INIT, WASMKERNEL_DIST), image alpine.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import assert from "node:assert";
import { v86lib } from "../host/v86.mjs";
import { loadImage, rootTree } from "./image.mjs";
import { startPod, podConfig, podFiles, PATH } from "./pod.mjs";

const env = process.env, here = import.meta.dirname;
const dist = env.WASMKERNEL_DIST ?? path.join(here, "../dist");
const arm64 = env.ARCH === "arm64";
const { boot } = await import(arm64 ? "../host/kernel.mjs" : "../host/kernel-i386.mjs");
const kernel = { [arm64 ? "cpu" : "v86"]: fs.readFileSync(path.join(dist, arm64 ? "a64-cpu.wasm" : "v86-user.wasm")), vmlinux: fs.readFileSync(path.join(dist, "vmlinux.wasm")) };
const bundle = path.join(dist, "v86-host.mjs");
const lib = !env.V86_SRC && fs.existsSync(bundle) ? await import(bundle) : await v86lib(env.V86_DIR);
const image = loadImage(path.join(env.IMAGES, "alpine"));

const SIZE = 4 << 20;
const script = `
wget -q -O - http://outside.example/hello; echo " out=$?"
wget -q -O - http://web.default.svc.cluster.local:8080/x; echo " claim=$?"
ping -c 1 -W 2 192.168.86.150 > /dev/null; echo "arp=$?"
nc -l -p 9000 -v 2>&1 | head -c 300; echo " connect=$?"
head -c ${SIZE} /dev/urandom > /tmp/big; md5sum < /tmp/big
nc -l -p 9001 < /tmp/big; echo "down=$?"
nc -l -p 9002 | md5sum; echo "up=$?"
echo done`;
const conf = podConfig({ args: ["/bin/sh", "-c", script], env: [PATH] });
const { tree, storage } = rootTree(image, podFiles(conf));
const fs9p = new lib.FS(storage);
fs9p.load_from_json(tree.v86());
let out = "";
const pod = await startPod({ boot, kernel, init: fs.readFileSync(env.INIT), lib, fs: fs9p, mtu: env.MTU ? Number(env.MTU) : undefined, log: (t) => { out += t; if (env.SHOW) process.stdout.write(t); } });
if (env.FRAMES) { const send = pod.adapter.send.bind(pod.adapter); pod.adapter.send = (f) => { if (f[23] === 6 && (f[34] << 8 | f[35]) === 9001) console.error('tx', f.length, 'iplen', f[16] << 8 | f[17], 'seq', f.readUInt32BE ? 0 : new DataView(f.buffer, f.byteOffset).getUint32(38), 'flags', f[47].toString(16)); return send(f); }; }
const a = pod.adapter, enc = new TextEncoder(), dec = new TextDecoder();
const seen = { fetch: [], dns: [], claim: [] };

a.fetch = async (url) => { seen.fetch.push(String(url)); return new Response("hello from outside", { headers: { "content-type": "text/plain" } }); };
// an A record for names of the cluster; the adapter answers the others
a.dns_resolver = (query) => {
  const q = new Uint8Array(query);
  let name = "", i = 12;
  while (q[i]) { name += dec.decode(q.subarray(i + 1, i + 1 + q[i])) + "."; i += q[i] + 1; }
  const qtype = q[i + 1] << 8 | q[i + 2], end = i + 5;
  if (!name.endsWith("cluster.local.")) return undefined;
  seen.dns.push(name);
  const r = new Uint8Array(end + (qtype === 1 ? 16 : 0));
  r.set(q.subarray(0, end));
  r[2] = 0x81; r[3] = 0x80; r[7] = qtype === 1 ? 1 : 0;
  if (qtype === 1) r.set([0xc0, 12, 0, 1, 0, 1, 0, 0, 0, 5, 0, 4, 10, 96, 0, 20], end);
  return Promise.resolve(r);
};
a.claim_tcp = (conn, packet) => {
  const dst = packet.ipv4.dest.join(".");
  if (dst !== "10.96.0.20") return false;
  seen.claim.push(`${dst}:${packet.tcp.dport}`);
  conn.on("data", (d) => { if (dec.decode(d).includes("\r\n\r\n")) { conn.write(enc.encode("HTTP/1.0 200 OK\r\nContent-Length: 12\r\n\r\nfrom service")); conn.close(); } });
  // answer the SYN later, as Go does after its dial
  setTimeout(() => conn.accept(), 20);
  return true;
};
a.arp_subnet = true;

const saw = (re, ms = 10000) => new Promise((resolve, reject) => {
  const end = performance.now() + ms;
  const t = setInterval(() => {
    const m = out.match(re);
    if (m) { clearInterval(t); resolve(m); } else if (performance.now() > end) { clearInterval(t); reject(new Error(`timeout: ${re}\n${out}\n${JSON.stringify({ seen, net: pod.stats.net })}`)); }
  }, 2);
});
// connects until the pod listens; resolves with the connection
// (onData from the start: the pod may send in the same turn of the event loop in which the connection opens)
const dial = async (port, src, onData) => {
  for (let i = 0; i < 2000; i++) {
    const c = a.connect(port, src);
    if (onData) c.on("data", onData);
    const ok = await new Promise((resolve) => { c.on("connect", () => resolve(true)); c.on("close", () => resolve(false)); setTimeout(() => resolve(false), 300); });
    if (ok) return c;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`nothing listens on ${port}\n${out}`);
};

await pod.go();
await saw(/arp=\d/);
{
  const c = await dial(9000, new Uint8Array([10, 244, 0, 7]));
  c.write(enc.encode("hi\n")); c.close();
}
const sum = (await saw(/([0-9a-f]{32}) {2}-\r?\n/))[1];
let down, up;
{
  const md5 = crypto.createHash("md5");
  let n = 0, full;
  const all = new Promise((resolve) => { full = resolve; });
  const t = performance.now();
  const c = await dial(9001, undefined, (d) => { md5.update(d); n += d.length; if (n >= SIZE) full(); });
  c.on("close", full); c.on("shutdown", full);
  await all;
  down = { bytes: n, md5: md5.digest("hex"), mbs: n / 1e6 / ((performance.now() - t) / 1000) };
  c.close();
}
await saw(/down=\d/);
const data = crypto.randomBytes(SIZE);
{
  const c = await dial(9002), t = performance.now();
  c.write(data); c.close();
  const got = (await saw(/([0-9a-f]{32}) {2}-\r?\nup=/))[1];
  up = { md5: got, mbs: SIZE / 1e6 / ((performance.now() - t) / 1000) };
}
await pod.wait("exit", (l) => l.startsWith("exit 0 ") || l.startsWith("halt "));
if (!env.SHOW) console.log(out);
console.log(JSON.stringify({ seen, down, up, net: pod.stats.net }));
assert.match(out, /hello from outside out=0/);
assert.deepEqual(seen.fetch, ["http://outside.example/hello"]);
assert.match(out, /from service claim=0/);
assert.ok(seen.dns.includes("web.default.svc.cluster.local.") && seen.claim.includes("10.96.0.20:8080"));
assert.match(out, /arp=0/);
assert.match(out, /10\.244\.0\.7/);
assert.equal(down.bytes, SIZE);
assert.equal(down.md5, sum);
assert.equal(up.md5, crypto.createHash("md5").update(data).digest("hex"));
console.log("ok");
process.exit(0);
