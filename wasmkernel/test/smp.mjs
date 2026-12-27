// SPDX-License-Identifier: MIT
// The modules that the tests boot, in Node.js: the kernel and the CPU of a pod, or with CPUS=<n>
// the kernel of a node on that many CPUs. This file is also the script of the workers of its CPUs, and
// with AHEAD=1 of the one that compiles for all machines (../host/ahead.mjs).
import fs from "node:fs";
import path from "node:path";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { compileFor } from "../host/ahead.mjs";
import { run } from "../host/kernelworker.mjs";

const SCRIPT = "a CPU of smp.mjs", COMPILER = "the compiler of smp.mjs";
if (!isMainThread && workerData === SCRIPT) {
  const post = (m) => parentPort.postMessage(m);
  parentPort.once("message", (d) => run(d, post).catch((e) => post({ error: String(e?.stack ?? e) })));
}
if (!isMainThread && workerData === COMPILER) parentPort.on("message", compileFor);

const { env } = process;
const compile = (file) => WebAssembly.compile(fs.readFileSync(file));
export const dist = env.WASMKERNEL_DIST ?? path.join(import.meta.dirname, "../dist");
/** 0: the kernel of a pod */
export const cpus = Number(env.CPUS ?? 0);

let compiling;
/** a port of the thread that compiles, undefined without AHEAD=1 */
export function compiler() {
  if (!Number(env.AHEAD)) return undefined;
  compiling ??= new Worker(new URL(import.meta.url), { workerData: COMPILER });
  compiling.unref();
  const { port1, port2 } = new MessageChannel();
  compiling.postMessage(port2, [port2]);
  return port1;
}

/** {cpu, vmlinux, compiler} for boot of host/kernel.mjs, and smp for a machine with several CPUs; room: see api/machine.mjs */
export async function kernel() {
  if (!cpus) return { compiler: compiler(), cpu: await compile(env.CPU ?? path.join(dist, "a64-cpu.wasm")), vmlinux: await compile(path.join(dist, "vmlinux.wasm")) };
  // one file has the kernel and the module of its CPUs (../smp.mjs)
  const vmlinux = await compile(path.join(dist, "node/vmlinux.wasm"));
  const [own] = WebAssembly.Module.customSections(vmlinux, "cpus"), [most] = new Uint32Array(own, 0, 1);
  if (most < cpus) throw new Error(`the kernel has ${most} CPUs`);
  const worker = () => new Worker(new URL(import.meta.url), { workerData: SCRIPT });
  return { vmlinux, cpu: await WebAssembly.compile(new Uint8Array(own, 4)), smp: { cpus, worker }, room: (most - 1) * (16 << 20) };
}
