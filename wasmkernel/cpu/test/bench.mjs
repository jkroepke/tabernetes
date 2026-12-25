// SPDX-License-Identifier: MIT
// Workloads on the CPU with the tiny kernel of a64user.mjs: every run is a fresh Node.js
// process (V8 shares compiled wasm code inside one), the table shows medians.
//   node test/bench.mjs [--n 5] [--only regex] [--wasm file[@threshold] ...] [--jit 0]
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { loadCPU, Kernel, runProgram } from "./a64user.mjs";

const dir = import.meta.dirname;
import { data, workloads } from "./workloads.mjs";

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
if (arg("child")) await child(arg("child"), arg("wasm"), arg("jit", "1"));
else if (process.argv[1] === import.meta.filename) {
  const n = +arg("n", 5), only = new RegExp(arg("only", "."));
  const wasms = process.argv.flatMap((a, i) => (a === "--wasm" ? [process.argv[i + 1]] : []));
  if (!wasms.length) wasms.push(path.join(dir, "../../dist/a64-cpu.wasm"));
  console.log("workload   wasm                    Minstr     ms   Mips  cpu ms  modules");
  for (const name of Object.keys(workloads).filter((w) => only.test(w))) {
    const res = wasms.map(() => []);
    for (let i = 0; i < n; i++) wasms.forEach((w, j) => {   // alternating rounds
      try { res[j].push(JSON.parse(execFileSync(process.execPath, [import.meta.filename, "--child", name, "--wasm", w, "--jit", arg("jit", "1")], { stdio: ["ignore", "pipe", "inherit"] }).toString())); }
      catch { res[j].push({ r: "crash", instructions: 0, ms: 0, cpu: 0 }); }
    });
    wasms.forEach((w, j) => {
      const ms = med(res[j].map((x) => x.ms)), ins = res[j][0].instructions;
      console.log(`${name.padEnd(10)} ${path.basename(w).padEnd(20)} ${(ins / 1e6).toFixed(1).padStart(9)} ${ms.toFixed(0).padStart(6)} ${(ins / ms / 1000).toFixed(1).padStart(6)} ${med(res[j].map((x) => x.cpu)).toFixed(0).padStart(7)} ${String(res[j][0].modules ?? "").padStart(6)} ${(res[j][0].bytes / 1024).toFixed(0).padStart(5)}K ${(100 * res[j][0].jitted / (ins || 1)).toFixed(0).padStart(3)}% jit, ${(res[j][0].jitted / (res[j][0].calls || 1)).toFixed(1)} per call, ${res[j][0].bails} bails ${res[j][0].r === 0 ? "" : "status " + res[j][0].r}`);
    });
  }
}
