// SPDX-License-Identifier: MIT
// Workloads on the CPU with the tiny kernel of a64user.mjs: every run is a fresh Node.js
// process (V8 shares compiled wasm code inside one), the table shows medians.
//   node test/bench.mjs [--n 5] [--only regex] [--wasm file[@threshold] ...] [--jit 0] [--v86]
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { loadCPU, Kernel, runProgram } from "./a64user.mjs";

const dir = import.meta.dirname;
import { data, workloads } from "./workloads.mjs";

// the same busybox applet on v86 in user mode (the i386 CPU of the pods of today) with
// the toy kernel of its tests: V86_DIR is a checkout with build/v86.wasm, BUSYBOX_386 a
// static linux/386 busybox
async function childV86(name) {
  const [, argv, size] = workloads[name];
  const v86 = process.env.V86_DIR;
  const { loadCPU, Kernel } = await import(path.join(v86, "tests/user/v86user.mjs"));
  const cpu = await loadCPU(path.join(v86, "build/v86.wasm"), 128 << 20, { ramAt: 32 << 20 });
  const k = new Kernel(cpu);
  if (size) k.stdin = data(size);
  const t0 = performance.now();
  const task = k.exec(new Uint8Array(fs.readFileSync(process.env.BUSYBOX_386)), argv), i0 = cpu.icount;
  k.out = "";
  const r = k.run(task, 100_000);
  const ms = performance.now() - t0;
  const u = process.resourceUsage();
  console.log(JSON.stringify({ r: r === "exit" ? task.exited : r, instructions: (cpu.icount - i0) >>> 0, ms, cpu: (u.userCPUTime + u.systemCPUTime) / 1000, modules: cpu.modules, bytes: 0, jitted: 0, calls: 0, bails: 0, out: k.out.slice(0, 60) }));
}

// wasm: a file, or file@n for a JIT threshold of n
async function child(name, wasm, jit) {
  const [prog, argv, size] = workloads[name];
  const [file, threshold] = wasm.split("@");
  const cpu = await loadCPU(file, 256 << 20, { jit: jit !== "0", threshold: threshold === undefined ? undefined : +threshold });
  const k = new Kernel(cpu);
  const elf = new Uint8Array(fs.readFileSync(path.join(dir, "bin", prog)));
  k.files.set("/bin/busybox", elf);
  const t0 = performance.now();
  const r = runProgram(k, elf, [prog, ...argv].slice(prog === "busybox" ? 1 : 0), size ? { stdin: data(size) } : {});
  const ms = performance.now() - t0;
  const u = process.resourceUsage();
  console.log(JSON.stringify({ r: r.r === "exit" ? r.status : r.killed || r.r, instructions: r.instructions, ms, cpu: (u.userCPUTime + u.systemCPUTime) / 1000, modules: cpu.modules, bytes: cpu.moduleBytes, fused: cpu.x.a64_jit_stat(2), calls: cpu.x.a64_jit_stat(3), bails: cpu.x.a64_jit_stat(4), jitted: cpu.x.a64_jit_stat(5) * 1024, out: (r.out || "").slice(0, 60) }));
}

const arg = (name, def) => { const i = process.argv.indexOf("--" + name); return i < 0 ? def : process.argv[i + 1]; };
const med = (a) => a.slice().sort((x, y) => x - y)[a.length >> 1];
if (arg("child") && arg("wasm") === "v86") await childV86(arg("child"));
else if (arg("child")) await child(arg("child"), arg("wasm"), arg("jit", "1"));
else if (process.argv[1] === import.meta.filename) {
  const n = +arg("n", 5), only = new RegExp(arg("only", "."));
  const wasms = process.argv.flatMap((a, i) => (a === "--wasm" ? [process.argv[i + 1]] : []));
  if (!wasms.length) wasms.push(path.join(dir, "../../dist/a64-cpu.wasm"));
  if (process.argv.includes("--v86")) wasms.push("v86");
  console.log("workload   wasm                    Minstr     ms   Mips  cpu ms  modules");
  for (const name of Object.keys(workloads).filter((w) => only.test(w))) {
    const list = wasms.filter((w) => w !== "v86" || workloads[name][0] === "busybox");
    const res = list.map(() => []);
    for (let i = 0; i < n; i++) list.forEach((w, j) => {   // alternating rounds
      try { res[j].push(JSON.parse(execFileSync(process.execPath, [import.meta.filename, "--child", name, "--wasm", w, "--jit", arg("jit", "1")], { stdio: ["ignore", "pipe", "inherit"] }).toString())); }
      catch (e) { res[j].push({ r: "crash", instructions: 0, ms: 0, cpu: 0 }); }
    });
    list.forEach((w, j) => {
      const ms = med(res[j].map((x) => x.ms)), ins = res[j][0].instructions;
      console.log(`${name.padEnd(10)} ${path.basename(w).padEnd(20)} ${(ins / 1e6).toFixed(1).padStart(9)} ${ms.toFixed(0).padStart(6)} ${(ins / ms / 1000).toFixed(1).padStart(6)} ${med(res[j].map((x) => x.cpu)).toFixed(0).padStart(7)} ${String(res[j][0].modules ?? "").padStart(6)} ${(res[j][0].bytes / 1024).toFixed(0).padStart(5)}K ${(100 * res[j][0].jitted / (ins || 1)).toFixed(0).padStart(3)}% jit, ${(res[j][0].jitted / (res[j][0].calls || 1)).toFixed(1)} per call, ${res[j][0].bails} bails ${res[j][0].r === 0 ? "" : "status " + res[j][0].r}`);
    });
  }
}
