#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Runs one container of an image on the wasm kernel and prints its console, to try images.
//
//   app.mjs <directory of pull.sh> [--mem MiB] [--http port[/path]] [--until regex] [--env K=V]
//           [--file path=host file] [--time s] [command args ...]     (default: entrypoint and cmd)
//
// WASMKERNEL_DIST, INIT, V86_DIR, MOUNT as in pod-bench.mjs; JIT=0, JIT_THRESHOLD; PROF=x.cpuprofile
import fs from "node:fs";
import path from "node:path";
import { v86lib } from "../host/v86.mjs";
import { boot } from "../host/kernel.mjs";
import { loadImage, rootTree, tabfsRoot } from "./image.mjs";
import { startPod, podConfig, podFiles, PATH } from "./pod.mjs";

const env = process.env, here = import.meta.dirname;
const dist = env.WASMKERNEL_DIST ?? path.join(here, "../dist");
const args = process.argv.slice(2), dir = args.shift();
const o = { mem: 512, env: [], file: [], time: 120 };
while (args[0]?.startsWith("--")) {
  const k = args.shift().slice(2);
  if (Array.isArray(o[k])) o[k].push(args.shift()); else o[k] = args.shift();
}
const conf = JSON.parse(fs.readFileSync(path.join(dir, "config.json"), "utf8")).config;
const wl = {
  args: args.length ? args : [...(conf.Entrypoint ?? []), ...(conf.Cmd ?? [])],
  env: [...(conf.Env ?? [PATH]), ...o.env], cwd: conf.WorkingDir || "/",
};
const bundle = path.join(dist, "v86-host.mjs");
const lib = fs.existsSync(bundle) ? await import(bundle) : await v86lib(env.V86_DIR);
const kernel = {
  cpu: await WebAssembly.compile(fs.readFileSync(env.CPU ?? path.join(dist, "a64-cpu.wasm"))),
  vmlinux: await WebAssembly.compile(fs.readFileSync(path.join(dist, "vmlinux.wasm"))),
  jit: env.JIT !== "0", jitThreshold: Number(env.JIT_THRESHOLD ?? 0),
};
const pc = podConfig(wl);
const extra = { ...podFiles(pc), ...Object.fromEntries(o.file.map((f) => { const i = f.indexOf("="); return [f.slice(0, i), fs.readFileSync(f.slice(i + 1))]; })) };
const tTree = performance.now();
let fs9p, tab;
if (env.MOUNT === "tabfs") tab = tabfsRoot(loadImage(dir, {}), extra);
else {
  const { tree, storage } = rootTree(loadImage(dir, {}), extra);
  fs9p = new lib.FS(storage);
  fs9p.load_from_json(tree.v86());
}
const treeMs = performance.now() - tTree;
let profiler;
if (env.PROF) {
  const insp = await import("node:inspector/promises");
  profiler = new insp.Session();
  profiler.connect();
  await profiler.post("Profiler.enable");
  await profiler.post("Profiler.setSamplingInterval", { interval: 500 });
  await profiler.post("Profiler.start");
}
const pod = await startPod({ boot, kernel, init: fs.readFileSync(env.INIT), lib, fs: fs9p, tabfs: tab, memory: Number(o.mem) << 20, cmdline: env.CMDLINE });
const t0 = performance.now();
let main0 = 0;
try { main0 = Number(fs.readFileSync(`/proc/self/task/${process.pid}/schedstat`, "utf8").split(" ")[0]) / 1e9; } catch {}
let seen = 0;
const show = () => { const c = pod.console(); process.stdout.write(c.slice(seen)); seen = c.length; };
const timer = setInterval(show, 100);
const end = async (why) => {
  clearInterval(timer);
  show();
  const s = pod.vm.stats;
  let main = 0;
  try { main = Number(fs.readFileSync(`/proc/self/task/${process.pid}/schedstat`, "utf8").split(" ")[0]) / 1e9 - main0; } catch {}
  const pu = process.cpuUsage();
  console.log(`\n== ${why} after ${((performance.now() - t0) / 1000).toFixed(2)} s (CPU: main thread ${main.toFixed(2)} s, process ${((pu.user + pu.system) / 1e6).toFixed(2)} s), ${(pod.vm.icount / 1e6).toFixed(0)}M user instructions, ${s.modules} modules, ${s.switches} switches, 9p ${pod.stats.p9.requests} in ${pod.stats.p9.ms.toFixed(0)} ms, tabfs ${pod.stats.tabfs.reads ?? 0} reads ${pod.stats.tabfs.stores ?? 0} stores ${pod.stats.tabfs.loads ?? 0} loads in ${(pod.stats.tabfs.ms ?? 0).toFixed(0)} ms, tree ${treeMs.toFixed(0)} ms`);
  if (env.JITSTAT) {
    const st = (k) => pod.vm.cpu.a64_jit_stat(k) >>> 0;
    console.log(`jit: ${st(0)} modules, ${st(1)} bytes, ${st(3)} calls, ${st(4)} bails, ${(st(5) / 1024).toFixed(1)}M instr in modules, all pages dropped ${st(6)} times, cold pages ${st(7)} times, code changed in ${st(8)} pages, ${st(9)} dropped`);
    if (env.JITSTAT === "2") { const u = []; for (let k = 1000; k < 1064; k++) if (st(k)) u.push(st(k).toString(16).padStart(8, "0")); console.log("not compiled: " + u.join(" ")); }
  }
  if (profiler) fs.writeFileSync(env.PROF, JSON.stringify((await profiler.post("Profiler.stop")).profile));
  process.exit(0);
};
setTimeout(() => end("timeout"), o.time * 1000);
await pod.go();
if (o.until) {
  const re = new RegExp(o.until);
  while (!re.test(pod.console())) await new Promise((r) => setTimeout(r, 20));
  console.log(`\n== "${o.until}" after ${((performance.now() - t0) / 1000).toFixed(2)} s`);
}
if (o.http) {
  const [port, ...p] = o.http.split("/");
  await pod.http(Number(port), o.time * 1000);
  const r = await pod.get(Number(port), "/" + p.join("/"), true);
  await end(`HTTP answer (${JSON.stringify(r?.slice(0, 300))})`);
}
if (!o.until || o.wait) await end(await pod.wait("exit", (l) => l.startsWith("exit 0 ") || l.startsWith("halt "), o.time * 1000));
await end("done");
