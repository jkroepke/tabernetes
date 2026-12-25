// SPDX-License-Identifier: MIT
// The modules of a kernel with more CPUs for user code (Node.js): CPUS=2 of app.mjs and k1/k3 tests.
import fs from "node:fs";
import path from "node:path";
import { Worker } from "node:worker_threads";

export async function smpKernel(dist, cpus, spin = 0) {
  const mod = (f) => WebAssembly.compile(fs.readFileSync(path.join(dist, f)));
  const kernel = fs.existsSync(path.join(dist, "vmlinux-nodata.wasm")) ? await mod("vmlinux-nodata.wasm") : undefined;
  return {
    cpu: await mod("a64-cpu-smp0.wasm"),
    vmlinux: await mod("vmlinux.wasm"),
    smp: {
      spin,
      kernel,
      cpus: await Promise.all(Array.from({ length: cpus - 1 }, (_, i) => mod(`a64-cpu-smp${i + 1}.wasm`))),
      worker: () => new Worker(new URL(kernel ? "../host/kernelworker.mjs" : "../host/cpuworker.mjs", import.meta.url)),
    },
  };
}
