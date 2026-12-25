// SPDX-License-Identifier: MIT
// A CPU of user mode beside the one of the kernel, in a worker: it gets the shared memory of a
// kernel and its own build of the CPU (cpu/build-smp.sh), and runs the jobs that the kernel puts
// into its control block (cpu/src/smp.rs, arch/wasm/kernel/usercpu.c).
import { jitHost } from "./jit.mjs";

const CPU_SIZE = 0x01000000, AREA = CPU_SIZE - 0x10000;

async function run(d, post) {
  const { memory, module, cpu } = d;
  const jit = jitHost(memory);
  const skew = performance.timeOrigin - d.clock;
  const { exports } = await WebAssembly.instantiate(module, {
    env: { memory },
    cpu: { now: () => performance.now() + skew, jit: jit.jit },
  });
  jit.table = exports.__indirect_function_table;
  exports.a64_init();
  if (d.jit === false) exports.a64_jit_config(0, 0);
  if (d.jitThreshold) exports.a64_jit_config(1, d.jitThreshold);
  const i32 = new Int32Array(memory.buffer);
  const state = (cpu * CPU_SIZE + AREA + 4) >> 2, done = (AREA + 0xff4) >> 2, pending = i32[(AREA + 32) >> 2] >> 2;
  const stat = (cpu * CPU_SIZE + AREA + 0xf00) >> 2;
  post({ ready: true });
  for (;;) {
    const s = Atomics.load(i32, state);
    if (s !== 1) { Atomics.wait(i32, state, s); continue; }
    const t = performance.now();
    exports.a64_job();
    // for the statistics of the host: jobs, and microseconds in them
    i32[stat]++;
    i32[stat + 1] += (performance.now() - t) * 1000;
    Atomics.or(i32, done, 1 << cpu);
    Atomics.store(i32, pending, 1);
    Atomics.notify(i32, done);
  }
}

if (typeof process !== "undefined" && process.versions?.node) {
  const { parentPort } = await import("node:worker_threads");
  parentPort.once("message", (d) => run(d, (m) => parentPort.postMessage(m)).catch((e) => parentPort.postMessage({ error: String(e?.stack ?? e) })));
}
else {
  globalThis.onmessage = (e) => run(e.data, (m) => globalThis.postMessage(m)).catch((x) => globalThis.postMessage({ error: String(x?.stack ?? x) }));
}
