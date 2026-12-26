#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Runs one container of an image on the wasm kernel and prints its console, to try images.
//
//   app.mjs <directory of pull.sh> [--mem MiB] [--http port[/path]] [--until regex] [--env K=V] [--user u]
//           [--file path=host file] [--time s] [command args ...]     (default: entrypoint and cmd)
//
// WASMKERNEL_DIST, INIT as in pod-bench.mjs; CPUS=<n>: the kernel of a node (node/vmlinux.wasm) with that many CPUs; JIT=0, JIT_THRESHOLD, JIT_CONFIG=key=value,... (a64_jit_config; 20=1 with JITSTAT=1: the modules count what they do); PROF=x.cpuprofile
import fs from "node:fs";
import path from "node:path";
import { loadImage, tabfsRoot } from "./image.mjs";
import { smpKernel } from "./smp.mjs";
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
  env: [...(conf.Env ?? [PATH]), ...o.env], cwd: conf.WorkingDir || "/", user: o.user ?? conf.User,
};
const jitConfig = (env.JIT_CONFIG ?? "").split(",").filter(Boolean).map((x) => x.split("=").map(Number));
const kernel = {
  ...env.CPUS ? await smpKernel(path.join(dist, "node/vmlinux.wasm"), Number(env.CPUS)) : {
    cpu: await WebAssembly.compile(fs.readFileSync(env.CPU ?? path.join(dist, "a64-cpu.wasm"))),
    vmlinux: await WebAssembly.compile(fs.readFileSync(path.join(dist, "vmlinux.wasm"))),
  },
  jit: env.JIT !== "0", jitThreshold: Number(env.JIT_THRESHOLD ?? 0), jitConfig,
};
const pc = podConfig(wl);
const extra = { ...podFiles(pc), ...Object.fromEntries(o.file.map((f) => { const i = f.indexOf("="); return [f.slice(0, i), fs.readFileSync(f.slice(i + 1))]; })) };
const root = tabfsRoot(loadImage(dir, {}), extra, 10 * 2 ** 30);
let profiler;
if (env.PROF) {
  const insp = await import("node:inspector/promises");
  profiler = new insp.Session();
  profiler.connect();
  await profiler.post("Profiler.enable");
  await profiler.post("Profiler.setSamplingInterval", { interval: 500 });
  await profiler.post("Profiler.start");
}
const pod = await startPod({ kernel, init: fs.readFileSync(env.INIT), tabfs: root, memory: Number(o.mem) * 2 ** 20, cmdline: env.CMDLINE });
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
  console.log(`\n== ${why} after ${((performance.now() - t0) / 1000).toFixed(2)} s (CPU: main thread ${main.toFixed(2)} s, process ${((pu.user + pu.system) / 1e6).toFixed(2)} s), ${(pod.vm.icount / 1e6).toFixed(0)}M user instructions, ${s.modules} modules, ${s.switches} switches, tabfs ${pod.stats.tabfs.reads ?? 0} reads ${pod.stats.tabfs.stores ?? 0} stores ${pod.stats.tabfs.loads ?? 0} loads in ${(pod.stats.tabfs.ms ?? 0).toFixed(0)} ms`);
  if (env.CPUS) for (const c of pod.vm.cpuStats()) console.log(`cpu ${c.cpu}: ${c.minstr}M instructions, ${c.minstr - c.compiled}M of them interpreted, ${c.modules} modules of ${(c.moduleBytes / 1e6).toFixed(1)} MB, ${c.taken} of another one, waited for others ${c.waits} times (${c.spins} spins), slept ${c.idles} times`);
  if (env.JITSTAT) {
    const st = (k) => pod.vm.cpu.a64_jit_stat(k) >>> 0;
    console.log(`jit: ${st(0)} modules, ${st(1)} bytes, ${st(3)} calls, ${st(4)} bails, ${(st(5) / 1024).toFixed(1)}M instr in modules, all pages dropped ${st(6)} times, cold pages ${st(7)} times, code changed in ${st(8)} pages, ${st(9)} dropped, ${st(10)} calls compiled as their target (${st(11)} functions of other pages)`);
    // a build with the feature "dbg" counts the exits of the modules
    if (st(68)) console.log(`bytes of Wasm: ${["register loads", "register stores", "TLB checks", "exits", "flags saved", "shared exit code", "pc of an exit", "budget"].map((k, i) => `${st(60 + i)} ${k}`).join(", ")}, of ${st(68)} for ${st(69)} instructions in ${st(70)} blocks; ${st(71)} entries of dispatch tables`);
    if (st(42)) console.log(`counts in modules (M): ${["register loads", "register stores", "TLB checks", "accesses without a check", "blocks", "dispatches", "flags saved", "V loads", "V stores", "exits to another page", "of them calls", "returns", "jumps", "YIELD and ISB", "reads of the clock (K)", "BR x16 or x17", "TLB checks of stores", "TLB checks of loads from written pages", "TLB checks through SP", "TLB checks below the mmap area"].map((k, i) => `${(st(40 + i) / 1024).toFixed(1)} ${k}`).join(", ")}`);
    // a build with the feature "prof": the calls between modules by the function that they call
    if (st(80) + st(82) + st(88)) console.log(`callees (K calls, without / with a call in them): ${["<= 16 instructions", "<= 32", "<= 64", "<= 128", "more"].map((k, i) => `${k} ${st(80 + 2 * i)} / ${st(81 + 2 * i)}`).join(", ")}, page not mapped ${st(90)}`);
    if (st(24)) console.log(`exits: ${["returns to a caller", "calls", "that came back", "that did not", "jumps", "not predicted by the cell", "back to turns"].map((k, i) => `${(st(20 + i) / 1e6).toFixed(1)}M ${k}`).join(", ")}`);
    if (env.JITSTAT === "2") { const u = []; for (let k = 1000; k < 1064; k++) if (st(k)) u.push(st(k).toString(16).padStart(8, "0")); console.log("not compiled: " + u.join(" ")); }
  }
  if (profiler) fs.writeFileSync(env.PROF, JSON.stringify((await profiler.post("Profiler.stop")).profile));
  process.exit(0);
};
setTimeout(() => end("timeout"), o.time * 1000);
await pod.go();
const ended = (l) => /^(?:exit 0|error 0|halt) /.test(l);
if (o.until) {
  const re = new RegExp(o.until);
  while (!re.test(pod.console()) && !pod.control.some(ended)) await new Promise((r) => setTimeout(r, 20));
  if (!re.test(pod.console())) await end(pod.control.find(ended));
  console.log(`\n== "${o.until}" after ${((performance.now() - t0) / 1000).toFixed(2)} s`);
}
if (o.http) {
  const [port, ...p] = o.http.split("/");
  const gone = pod.wait("exit", ended, 1e9);
  if (await Promise.race([gone, pod.http(Number(port), 1e9).then(() => "")])) await end(await gone);
  const r = await pod.get(Number(port), "/" + p.join("/"), true);
  await end(`HTTP answer (${JSON.stringify(r?.slice(0, 300))})`);
}
if (!o.until || o.wait) await end(await pod.wait("exit", ended, 1e9));
await end("done");
