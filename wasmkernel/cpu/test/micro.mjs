// SPDX-License-Identifier: MIT
// Runs one program of micro.S and prints the time per instruction.
import fs from "node:fs";
import path from "node:path";
import { loadCPU, Kernel, runProgram } from "./a64user.mjs";
const cpu = await loadCPU(process.env.CPU ?? path.join(import.meta.dirname, "../../dist/a64-cpu.wasm"), 256 << 20, { jit: process.env.JIT !== "0" });
if (process.env.NOCHAIN) cpu.x.a64_jit_config(3, 0);
if (process.env.RLIMIT) cpu.x.a64_jit_config(4, +process.env.RLIMIT);
if (process.env.RMAX) cpu.x.a64_jit_config(5, +process.env.RMAX);
const k = new Kernel(cpu);
const t0 = performance.now();
const r = runProgram(k, new Uint8Array(fs.readFileSync(process.argv[2])), ["m"], {});
const ms = performance.now() - t0;
console.log(path.basename(process.argv[2]), r.r, (r.instructions / 1e6).toFixed(0) + "M", ms.toFixed(0) + " ms", (ms * 1e6 / r.instructions).toFixed(2) + " ns/instr", "modules", cpu.modules, "calls", cpu.x.a64_jit_stat(3), "bails", cpu.x.a64_jit_stat(4), "regions", [30, 31, 32, 33, 34, 35].map((i) => cpu.x.a64_jit_stat(i)).join(" "));
