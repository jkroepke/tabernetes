// SPDX-License-Identifier: MIT
// The modules that the tests boot, in Node.js: the kernel and the CPU of a pod, or with CPUS=<n>
// the kernel of a node on that many CPUs. This file is also the script of the workers of its CPUs.
import fs from "node:fs";
import path from "node:path";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { run } from "../host/kernelworker.mjs";

const SCRIPT = "a CPU of smp.mjs";
if (!isMainThread && workerData === SCRIPT) {
  const post = (m) => parentPort.postMessage(m);
  parentPort.once("message", (d) => run(d, post).catch((e) => post({ error: String(e?.stack ?? e) })));
}

const { env } = process;
const compile = (file) => WebAssembly.compile(fs.readFileSync(file));
export const dist = env.WASMKERNEL_DIST ?? path.join(import.meta.dirname, "../dist");
/** 0: the kernel of a pod */
export const cpus = Number(env.CPUS ?? 0);

/** {cpu, vmlinux} for boot of host/kernel.mjs, and smp for a machine with several CPUs */
export async function kernel() {
  if (!cpus) return { cpu: await compile(env.CPU ?? path.join(dist, "a64-cpu.wasm")), vmlinux: await compile(path.join(dist, "vmlinux.wasm")) };
  // one file has the kernel and its CPUs (../smp.mjs)
  const vmlinux = await compile(path.join(dist, "node/vmlinux.wasm"));
  const all = await Promise.all(Array.from({ length: cpus }, (_, n) => WebAssembly.compile(WebAssembly.Module.customSections(vmlinux, `cpu${n}`)[0])));
  return { vmlinux, cpu: all[0], smp: { cpus: all.slice(1), worker: () => new Worker(new URL(import.meta.url), { workerData: SCRIPT }) } };
}
