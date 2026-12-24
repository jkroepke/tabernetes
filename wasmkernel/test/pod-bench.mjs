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
// MTU, CMDLINE, MOUNT (9p|erofs, see blk.mjs), PROF=x.cpuprofile [PROFROUND=n]
import fs from "node:fs";
import path from "node:path";
import { boot } from "../host/kernel-i386.mjs";
import { v86lib } from "../host/v86.mjs";
import { loadImage, rootTree } from "./image.mjs";
import { startPod, podConfig, podFiles, PATH } from "./pod.mjs";

const env = process.env, here = import.meta.dirname;
const dist = env.WASMKERNEL_DIST ?? path.join(here, "../dist");
const [workload = "nginx", rounds = "3"] = process.argv.slice(2);

// the scripts of tools/pod-bench/core.mjs of jkroepke/v86
const CPU_SCRIPT = "i=0; while [ $i -lt 30000 ]; do i=$((i+1)); done; cat /bin/busybox /bin/busybox /bin/busybox /bin/busybox > /tmp/b; gzip -c /tmp/b > /tmp/b.gz; gunzip -c /tmp/b.gz | sha256sum; sha256sum /tmp/b; echo done";
const GLIBC_SCRIPT = "find / -xdev -name '*.pm' | xargs cat > /tmp/a; cat /tmp/a /tmp/a /tmp/a /tmp/a > /tmp/b; grep -c sub /tmp/b; grep -ci 'return undef' /tmp/b; sort /tmp/b | uniq | wc -l; tr a-z A-Z < /tmp/b | grep -c SUB; sed 's/my /our /g' /tmp/b | wc -c; awk '{n+=length($0)} END {print n}' /tmp/b; cut -c1-20 /tmp/b | sort -u | wc -l; cmp /tmp/b /tmp/b; sha256sum /tmp/b; sha256sum < /tmp/b; echo done";
const WARM_SCRIPT = "httpd -p 127.0.0.1:8080 -h /etc; for i in 1 2 3 4 5 6 7 8; do wget -q -O /tmp/p http://127.0.0.1:8080/passwd; ls -l /usr/bin /lib > /dev/null; cat /etc/* 2>/dev/null | gzip | wc -c > /dev/null; done; find / -xdev > /tmp/b; sha256sum /tmp/b; sha256sum < /tmp/b; echo done";
// many files: every file of the image is read once (what a first start of a large program does)
const FILES_SCRIPT = "find /usr /etc /var /bin /sbin /lib -xdev -type f | xargs cat | wc -c; find / -xdev | wc -l; echo done";
const nginx = { args: ["/docker-entrypoint.sh", "nginx", "-g", "daemon off;"], env: [PATH, "NGINX_VERSION=1"], http: 80 };
const sh = (script) => ({ args: ["/bin/sh", "-c", script], env: [PATH] });
const workloads = {
  nginx: ["nginx", nginx], "nginx-alpine": ["nginx-alpine", nginx],
  glibc: ["nginx", sh(env.SCRIPT ?? GLIBC_SCRIPT)], files: ["nginx", sh(FILES_SCRIPT)],
  warm: ["alpine", sh(WARM_SCRIPT)], cpu: ["alpine", sh(env.SCRIPT ?? CPU_SCRIPT)], tiny: ["alpine", sh("echo done")],
};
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
const kernel = {
  v86: await WebAssembly.compile(fs.readFileSync(path.join(dist, "v86-user.wasm"))),
  vmlinux: await WebAssembly.compile(fs.readFileSync(path.join(dist, "vmlinux.wasm"))),
};
const compile = performance.now() - tc;

function make(extra = {}) {
  let fs9p;
  if (!root) {
    const { tree, storage } = rootTree(image, podFiles(conf));
    fs9p = new lib.FS(storage);
    fs9p.load_from_json(tree.v86());
  }
  return startPod({ boot, kernel, init, lib, fs: fs9p, root, mtu: env.MTU ? Number(env.MTU) : undefined, cmdline: env.CMDLINE, ...extra });
}

let prewarm;
if (env.PREWARM === "1") {
  const t = performance.now(), c = cpu();
  const pod = await make();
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
  const user = new Uint32Array(pod.vm.memory.buffer, 664, 1)[0];
  r.minstr = user / 1e6;
  r.p9 = pod.stats.p9.requests; r.p9ms = pod.stats.p9.ms; r.p9later = pod.stats.p9.later;
  r.blk = pod.stats.blk?.requests; r.blkms = pod.stats.blk?.ms;
  r.reads = image.stats.reads; r.readMB = image.stats.bytes / 1048576; r.readms = image.stats.ms;
  r.switches = pod.vm.stats.switches; r.modules = pod.vm.stats.modules;
  results.push(r);
  const f = (v, d = 0) => (v === undefined ? "-" : v.toFixed(d));
  console.log(`${workload} round ${i}: ready ${f(r.ready)} ms, started ${f(r.started)} ms, done ${f(r.done)} ms, total ${f(r.total)} ms, cpu ${f(r.cpu)} ms, process ${f(r.pcpu)} ms, ` +
    `${f(r.minstr, 1)}M user instr, 9p ${f(r.p9)} calls ${f(r.p9ms, 1)} ms (${f(r.p9later)} later), blk ${f(r.blk)} calls ${f(r.blkms, 1)} ms, layer reads ${f(r.reads)} ${f(r.readMB, 1)} MiB ${f(r.readms, 1)} ms, ${r.switches} switches, ${r.modules} JIT modules`);
  if (env.TYPES) console.log(JSON.stringify(pod.stats));
}
const median = (k) => { const a = results.map((r) => r[k]).filter((v) => v !== undefined).sort((x, y) => x - y); return a.length ? a[Math.floor((a.length - 1) / 2)] : undefined; };
const out = { workload, compile, prewarm, first: results[0] };
if (results.length > 1) { out.later = {}; const rest = results.slice(1); for (const k of Object.keys(results[0])) { const a = rest.map((r) => r[k]).filter((v) => v !== undefined).sort((x, y) => x - y); out.later[k] = a[Math.floor((a.length - 1) / 2)]; } }
console.log("RESULT " + JSON.stringify(out));
process.exit(0);
