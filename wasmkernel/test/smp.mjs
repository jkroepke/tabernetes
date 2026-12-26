// SPDX-License-Identifier: MIT
// The modules of a machine with several CPUs, in Node.js: CPUS=2 of app.mjs and of the tests.
// This file is also the script of the workers of its CPUs.
import fs from "node:fs";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { run } from "../host/kernelworker.mjs";

const SCRIPT = "a CPU of smp.mjs";
if (!isMainThread && workerData === SCRIPT) {
  const post = (m) => parentPort.postMessage(m);
  parentPort.once("message", (d) => run(d, post).catch((e) => post({ error: String(e?.stack ?? e) })));
}

/** The kernel with CONFIG_SMP and its CPUs, from the file that smp.mjs of the build made. */
export async function smpKernel(file, cpus) {
  const vmlinux = await WebAssembly.compile(fs.readFileSync(file));
  const all = await Promise.all(Array.from({ length: cpus }, (_, n) => WebAssembly.compile(WebAssembly.Module.customSections(vmlinux, `cpu${n}`)[0])));
  return { vmlinux, cpu: all[0], smp: { cpus: all.slice(1), worker: () => new Worker(new URL(import.meta.url), { workerData: SCRIPT }) } };
}
