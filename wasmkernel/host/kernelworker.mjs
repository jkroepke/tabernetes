// SPDX-License-Identifier: MIT
// Another CPU of a kernel with CONFIG_SMP, in a worker: an instance of the kernel (without its
// data, which is in the memory already) and one of the CPU of user mode, in the shared memory.
// Tasks that start here keep their stacks here. The devices are at the worker of CPU 0: a call
// of one waits until that has run it (serve in kernel.mjs).
import { jitHost } from "./jit.mjs";

class Exit extends Error {
  constructor(how) { super("exit " + how); this.how = how; }
}
const DEAD = { dead: true };

// How far performance.now() of CPU 0 is ahead of the one here. Both are the same clock with another
// start, and performance.timeOrigin tells the starts apart by some 5 us only: a program that goes from one
// CPU to the other would see the time go back. So this asks CPU 0 (cpu_start in kernel.mjs), and
// what it answers lies between the time before and after that. In Chrome, where the clock has steps
// of 5 us, one answer inside a step is exact.
function clockSkew(box, answer) {
  let lo = -Infinity, hi = Infinity;
  for (let i = 0; i < 200 && hi - lo > 1e-6; i++) {
    const before = performance.now();
    Atomics.store(box, 3, 2);
    while (Atomics.load(box, 3) === 2);
    const after = performance.now();
    lo = Math.max(lo, answer[0] - after);
    hi = Math.min(hi, answer[0] - before);
  }
  Atomics.store(box, 3, 4);
  return (lo + hi) / 2;
}

/**
 * Runs CPU d.cpu; it returns when the CPU waits for its start.
 * @param {object} d the message of kernel.mjs
 * @param {(message: object) => void} post answers: {ready}, {exit}, {error}
 */
export async function run(d, post) {
  const { memory, cpu: n } = d;
  const i32 = new Int32Array(memory.buffer), u8 = new Uint8Array(memory.buffer);
  let skew = 0;
  const now = () => performance.now() + skew;
  const jit = jitHost(memory);
  const cpu = (await WebAssembly.instantiate(d.cpuModule, { env: { memory }, cpu: { now, jit: jit.jit } })).exports;
  jit.table = cpu.__indirect_function_table;
  cpu.a64_tables(d.tables);
  cpu.a64_shared(d.shared);

  // --- calls of the devices ---
  const box = new Int32Array(d.boxes, n * 256, 4), args = new Float64Array(d.boxes, n * 256 + 16, 16);
  const idles = new Int32Array(d.boxes, n * 256 + 144, 1);
  let flag = 0, pending = 0, pending0 = 0;
  const call = (index) => (...a) => {
    box[1] = index;
    // an i64 is a BigInt here: bit 8 + i says that argument i is one
    let types = a.length;
    for (let i = 0; i < a.length; i++) {
      if (typeof a[i] === "bigint") types |= 256 << i;
      args[i] = Number(a[i]);
    }
    box[2] = types;
    Atomics.store(box, 0, 1);
    Atomics.store(i32, flag, 1);
    Atomics.store(i32, d.info0 >> 2, 1);
    Atomics.notify(i32, pending0);
    while (Atomics.load(box, 0) === 1) Atomics.wait(box, 0, 1);
    return box[2] ? BigInt(args[15]) : args[15];
  };

  // --- tasks, as in kernel.mjs ---
  const parked = new Map();
  let taskEntry; // eslint-disable-line prefer-const -- set once the kernel is there
  const fail = (e) => {
    if (e === DEAD) return;
    post(e instanceof Exit ? { exit: e.how } : { error: String(e?.stack ?? e) });
  };
  const resume = (next) => {
    const go = parked.get(next);
    if (go) { parked.delete(next); go(); }
    else queueMicrotask(() => taskEntry().catch(fail));
  };
  const host = {};
  d.imports.forEach((name, i) => { host[name] = call(i); });
  Object.assign(host, {
    now,
    realtime: () => Date.now(),
    random: (ptr, len) => { ptr >>>= 0; for (let i = 0; i < len; i += 65536) u8.set(crypto.getRandomValues(new Uint8Array(Math.min(len - i, 65536))), ptr + i); },
    exit: (how) => { throw new Exit(how); },
    serve: () => {},
    switch_to: new WebAssembly.Suspending((prev, next) => new Promise((resolve) => { parked.set(prev, resolve); resume(next); })),
    switch_last: (next) => { resume(next); throw DEAD; },
    task_free: (task) => { parked.delete(task); },
    idle: (ms) => { idles[0]++; Atomics.wait(i32, pending, 0, ms < 0 ? Infinity : ms); },
    yield: () => {},
  });
  const k = (await WebAssembly.instantiate(d.kernelModule, { env: { memory }, host, cpu })).exports;
  flag = Number(k.wasm_host_calls.value) >> 2;
  pending0 = Number(k.wasm_irq_pending.value) >> 2;
  pending = pending0 + n * 16;
  taskEntry = WebAssembly.promising(k.wasm_task_entry);
  post({ ready: true });
  Atomics.wait(box, 3, 0);
  skew = clockSkew(box, args) + d.clockOffset;
  if (d.jit === false) cpu.a64_jit_config(0, 0);
  WebAssembly.promising(k.wasm_secondary)(n).catch(fail);
}
