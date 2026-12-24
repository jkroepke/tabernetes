#!/usr/bin/env node
// Pod starts on the wasm kernel, measured like tools/pod-bench of jkroepke/v86 measures the pod
// VM of today (the same workloads and scripts), so that the two can be compared.
//
//   pod-bench.mjs <workload> [rounds]     prints a line per round and the medians as JSON
//
// Workloads: nginx (Debian, to the first HTTP answer), nginx-alpine, glibc (text tools over
// many files of the Debian image), warm (busybox: httpd and wget over loopback, ls, gzip,
// find), cpu (shell loop, gzip, sha256), tiny (echo).
//
// IMAGES   directory with the images of test/pull.sh (nginx, nginx-alpine, alpine)
// INIT     vm/init of tabernetes; V86_DIR, WASMKERNEL_DIST as in bench.mjs
// READ     sync (default: pread into the pages, like an OPFS sync access handle), memory, async
// PREWARM  1: boot a VM and run the "warm" command of init before round 0, as a tab does at
//          its prompt; round 0 is then the first pod of a tab
// ARCH     386 (default: the i386 kernel with the CPU of v86, host/kernel-i386.mjs) or arm64 (host/kernel.mjs)
// JITSTAT  1: the counters of the JIT per round, 2: also instructions that were not compiled
// MTU, CMDLINE, MOUNT (9p|tabfs|erofs, see tabfs.mjs and blk.mjs), PROF=x.cpuprofile [PROFROUND=n]
import fs from "node:fs";
import path from "node:path";
import { v86lib } from "../host/v86.mjs";
import { loadImage, rootTree, tabfsRoot } from "./image.mjs";
import { startPod, podConfig, podFiles } from "./pod.mjs";
import { workloads } from "./workloads.mjs";

const env = process.env, here = import.meta.dirname;
const dist = env.WASMKERNEL_DIST ?? path.join(here, "../dist");
const [workload = "nginx", rounds = "3"] = process.argv.slice(2);

const [imageName, wl] = workloads[workload];

const bundle = path.join(dist, "v86-host.mjs");
const lib = !env.V86_SRC && fs.existsSync(bundle) ? await import(bundle) : await v86lib(env.V86_DIR);
const image = loadImage(path.join(env.IMAGES, imageName), { read: env.READ });
const init = fs.readFileSync(env.INIT);
const conf = podConfig(wl);
let root;
if (env.MOUNT === "erofs") root = (await import("./erofs-root.mjs")).erofsRoot(image, podFiles(conf), { read: env.READ });

// CPU time of the main thread and of the process (Linux)
const schedstat = `/proc/self/task/${process.pid}/schedstat`;
const cpu = () => { try { return Number(fs.readFileSync(schedstat, "utf8").split(" ")[0]) / 1e6; } catch { return 0; } };
const pcpu = () => { const u = process.cpuUsage(); return (u.user + u.system) / 1000; };

const tc = performance.now();
const arm64 = env.ARCH === "arm64";
const { boot } = await import(arm64 ? "../host/kernel.mjs" : "../host/kernel-i386.mjs");
const kernel = {
  ...(arm64 ? { cpu: await WebAssembly.compile(fs.readFileSync(env.CPU ?? path.join(dist, "a64-cpu.wasm"))), jit: env.JIT !== "0", jitThreshold: Number(env.JIT_THRESHOLD ?? 0) }
    : { v86: await WebAssembly.compile(fs.readFileSync(path.join(dist, "v86-user.wasm"))) }),
  vmlinux: await WebAssembly.compile(fs.readFileSync(path.join(dist, "vmlinux.wasm"))),
};
const compile = performance.now() - tc;

function make(extra = {}) {
  let fs9p, tab;
  if (env.MOUNT === "tabfs") tab = tabfsRoot(image, podFiles(conf));
  else if (!root) {
    const { tree, storage } = rootTree(image, podFiles(conf));
    fs9p = new lib.FS(storage);
    fs9p.load_from_json(tree.v86());
  }
  return startPod({ boot, kernel, init, lib, fs: fs9p, root, tabfs: tab, mtu: env.MTU ? Number(env.MTU) : undefined, cmdline: env.CMDLINE, ...extra });
}

let prewarm;
if (env.PREWARM === "1") {
  const t = performance.now(), c = cpu();
  const pod = await make({ kernel: { ...kernel, jitThreshold: Number(env.PREWARM_THRESHOLD ?? 300) } });
  pod.line.send("warm");
  await pod.wait("warmed", (l) => l === "warmed");
  prewarm = { ms: performance.now() - t, cpu: cpu() - c };
  console.log(`prewarm: ${prewarm.ms.toFixed(0)} ms, cpu ${prewarm.cpu.toFixed(0)} ms`);
  // TurboFan runs on other threads
  await new Promise((r) => setTimeout(r, Number(env.PREWARM_WAIT ?? 300)));
}

let profiler;
if (env.PROF) {
  const insp = await import("node:inspector/promises");
  profiler = new insp.Session();
  profiler.connect();
  await profiler.post("Profiler.enable");
  await profiler.post("Profiler.setSamplingInterval", { interval: 100 });
}
const profRound = Number(env.PROFROUND ?? 0);

const results = [];
for (let i = 0; i < Number(rounds); i++) {
  globalThis.gc?.();
  for (const s of [image.stats]) { s.reads = 0; s.bytes = 0; s.ms = 0; }
  if (profiler && i === profRound) await profiler.post("Profiler.start");
  const t0 = performance.now(), c0 = cpu(), p0 = pcpu();
  const pod = await make();
  await pod.go();
  const r = { ready: pod.times.ready, started: pod.times.started };
  if (wl.http) {
    await pod.http(wl.http);
  } else {
    const exit = await pod.wait("exit", (l) => l.startsWith("exit 0 ") || l.startsWith("halt "), 600000);
    const con = pod.console();
    if (exit !== "exit 0 0" || !con.includes("done")) throw new Error(`${workload} failed: ${exit}\n${con.slice(-3000)}`);
    if (env.SHOW) console.log(con);
  }
  r.done = performance.now() - pod.times.go;
  r.total = performance.now() - t0;
  r.cpu = cpu() - c0;
  r.pcpu = pcpu() - p0;
  if (profiler && i === profRound) fs.writeFileSync(env.PROF, JSON.stringify((await profiler.post("Profiler.stop")).profile));
  const user = arm64 ? pod.vm.icount : new Uint32Array(pod.vm.memory.buffer, 664, 1)[0];
  r.minstr = user / 1e6;
  r.p9 = pod.stats.p9.requests; r.p9ms = pod.stats.p9.ms; r.p9later = pod.stats.p9.later;
  r.blk = pod.stats.blk?.requests; r.blkms = pod.stats.blk?.ms;
  r.tab = pod.stats.tabfs?.reads; r.tabms = pod.stats.tabfs?.ms; r.tabstores = pod.stats.tabfs?.stores;
  r.reads = image.stats.reads; r.readMB = image.stats.bytes / 1048576; r.readms = image.stats.ms;
  r.switches = pod.vm.stats.switches; r.modules = pod.vm.stats.modules;
  results.push(r);
  const f = (v, d = 0) => (v === undefined ? "-" : v.toFixed(d));
  console.log(`${workload} round ${i}: ready ${f(r.ready)} ms, started ${f(r.started)} ms, done ${f(r.done)} ms, total ${f(r.total)} ms, cpu ${f(r.cpu)} ms, process ${f(r.pcpu)} ms, ` +
    `${f(r.minstr, 1)}M user instr, 9p ${f(r.p9)} calls ${f(r.p9ms, 1)} ms (${f(r.p9later)} later), blk ${f(r.blk)} calls ${f(r.blkms, 1)} ms, tabfs ${f(r.tab)} reads ${f(r.tabms, 1)} ms ${f(r.tabstores)} stores, layer reads ${f(r.reads)} ${f(r.readMB, 1)} MiB ${f(r.readms, 1)} ms, ${r.switches} switches, ${r.modules} JIT modules`);
  if (env.TYPES) console.log(JSON.stringify(pod.stats));
  if (env.JITSTAT && arm64) {
    const st = (k) => pod.vm.cpu.a64_jit_stat(k) >>> 0;
    console.log(`jit: ${st(0)} modules, ${st(1)} bytes, ${st(3)} calls, ${st(4)} bails, ${(st(5) / 1024).toFixed(1)}M instr in modules`);
    if (env.JITSTAT === "2") { const u = []; for (let k = 1000; k < 1064; k++) if (st(k)) u.push(st(k).toString(16).padStart(8, "0")); console.log("not compiled: " + u.join(" ")); }
  }
}
const out = { workload, compile, prewarm, first: results[0] };
if (results.length > 1) { out.later = {}; const rest = results.slice(1); for (const k of Object.keys(results[0])) { const a = rest.map((r) => r[k]).filter((v) => v !== undefined).sort((x, y) => x - y); out.later[k] = a[Math.floor((a.length - 1) / 2)]; } }
console.log("RESULT " + JSON.stringify(out));
process.exit(0);
