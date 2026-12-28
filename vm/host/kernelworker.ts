// SPDX-License-Identifier: MIT
// Another CPU of a kernel with CONFIG_SMP, in a worker: an instance of the kernel (without its
// data, which is in the memory already) and one of the CPU of user mode, in the shared memory.
// Tasks that start here keep their stacks here. The devices are at the worker of CPU 0: a call
// of one waits until that has run it (serve in kernel.ts).
import { jitHost } from "./jit.ts";
import type { Exports } from "./types.ts";

/** What boot() of kernel.ts sends to the worker of another CPU. */
export interface CPUMessage {
  memory: WebAssembly.Memory;
  cpuModule: WebAssembly.Module;
  kernelModule: WebAssembly.Module;
  /** its number */
  cpu: number;
  /** the addresses of its decoded instructions, and of the compiled code that the CPUs share */
  tables: number;
  shared: number;
  /** for the calls of the devices */
  boxes: SharedArrayBuffer;
  /** the names of the functions of the host */
  imports: string[];
  /** a64_info() of CPU 0 */
  info0: number;
  jit?: boolean;
  clockOffset: number;
}
/** What it answers. */
export interface CPUAnswer { ready?: true; exit?: number | string; error?: string }

class Exit extends Error {
  declare how: number | string;
  constructor(how: number | string) { super("exit " + how); this.how = how; }
}
const DEAD = { dead: true };
const CPU_SIZE = 0x01000000; // of cpu/src/layout.rs

// How far performance.now() of CPU 0 is ahead of the one here. Both are the same clock with another
// start, and performance.timeOrigin tells the starts apart by some 5 us only: a program that goes from one
// CPU to the other would see the time go back. So this asks CPU 0 (tellTime in kernel.ts), and
// what it answers lies between the time before and after that. In Chrome, where the clock has steps
// of 5 us, one answer inside a step is exact. On a busy computer both threads may have the same core,
// and the answers come late: it goes on until enough did not.
function clockSkew(box: Int32Array, answer: Float64Array) {
  let lo = -Infinity, hi = Infinity;
  const start = performance.now();
  for (let same = 0, before = start; hi - lo > 1e-6 && (same < 50 || hi - lo > 2e-3) && before - start < 500; same++) {
    before = performance.now();
    say(box, 3, 2);
    changed(box, 3, 2);
    const least = answer[0] - performance.now(), most = answer[0] - before;
    if (least > lo || most < hi) same = 0;
    lo = Math.max(lo, least);
    hi = Math.min(hi, most);
  }
  say(box, 3, 4);
  return (lo + hi) / 2;
}
const ASLEEP = 256;
/** Writes a number for which another thread waits with `changed`. */
export function say(box: Int32Array, at: number, value: number) {
  if (Atomics.exchange(box, at, value) & ASLEEP) Atomics.notify(box, at);
}
/** Waits until the number is no longer `value`, and returns it. When that takes long, it sleeps: the other thread may need the core. */
export function changed(box: Int32Array, at: number, value: number) {
  for (let i = 0; i < 2000 && Atomics.load(box, at) === value; i++);
  if (Atomics.compareExchange(box, at, value, value | ASLEEP) === value) Atomics.wait(box, at, value | ASLEEP);
  return Atomics.load(box, at);
}

/** ms on one clock for all threads of the machine */
export const clock = () => performance.timeOrigin + performance.now();
/**
 * How long a CPU sleeps, for busy() of kernel.ts. The two numbers are in us: the sum, and since when it
 * sleeps now (0: it does not). Another thread reads the second one first: in between it can only
 * count too much sleep, never too little.
 */
export const sleeper = (at: BigInt64Array) => {
  const us = () => BigInt(Math.round(clock() * 1000));
  return {
    sleep() { Atomics.store(at, 1, us()); },
    wake() {
      const since = Atomics.load(at, 1);
      if (!since) return;
      Atomics.add(at, 0, us() - since);
      Atomics.store(at, 1, 0n);
    },
  };
};

/** a CPU that waits for another one gives its core back for a moment, unless the word at changed */
export const naps = (i32: Int32Array) => (at: number, value: number) => { Atomics.wait(i32, at >> 2, value | 0, 0.05); };

/**
 * Runs CPU d.cpu; it returns when the CPU waits for its start.
 * @param d the message of kernel.ts
 * @param post answers: {ready}, {exit}, {error}
 */
export async function run(d: CPUMessage, post: (message: CPUAnswer) => void) {
  const { memory, cpu: n } = d;
  const i32 = new Int32Array(memory.buffer), u8 = new Uint8Array(memory.buffer);
  let skew = 0;
  const timer = performance; // as in kernel.mjs
  const now = () => timer.now() + skew;
  const jit = jitHost(memory);
  const cpu = (await WebAssembly.instantiate(d.cpuModule, { env: { memory, base: n * CPU_SIZE }, cpu: { now, jit: jit.jit, nap: naps(i32) } })).exports as Exports;
  jit.table = cpu.__indirect_function_table;
  cpu.a64_tables(d.tables);
  cpu.a64_shared(d.shared);

  // --- calls of the devices ---
  const box = new Int32Array(d.boxes, n * 256, 4), args = new Float64Array(d.boxes, n * 256 + 16, 16);
  const idles = new Int32Array(d.boxes, n * 256 + 144, 1), rest = sleeper(new BigInt64Array(d.boxes, n * 256 + 152, 2));
  let flag = 0, pending = 0, pending0 = 0;
  const call = (index: number) => (...a: (number | bigint)[]) => {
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
    rest.sleep();
    while (Atomics.load(box, 0) === 1) Atomics.wait(box, 0, 1);
    rest.wake();
    return box[2] ? BigInt(args[15]) : args[15];
  };

  // --- tasks, as in kernel.ts ---
  const parked = new Map<number, { resolve(): void; reject(why: unknown): void }>();
  let taskEntry: () => Promise<unknown>; // eslint-disable-line prefer-const -- set once the kernel is there
  const fail = (e: unknown) => {
    if (e === DEAD) return;
    post(e instanceof Exit ? { exit: e.how } : { error: String((e as Error | undefined)?.stack ?? e) });
  };
  const resume = (next: number) => {
    const go = parked.get(next);
    if (go) { parked.delete(next); go.resolve(); }
    else queueMicrotask(() => taskEntry().catch(fail));
  };
  const host: Record<string, unknown> = {};
  d.imports.forEach((name, i) => { host[name] = call(i); });
  Object.assign(host, {
    now,
    realtime: () => Date.now(),
    random: (ptr: number, len: number) => { ptr >>>= 0; for (let i = 0; i < len; i += 65536) u8.set(crypto.getRandomValues(new Uint8Array(Math.min(len - i, 65536))), ptr + i); },
    exit: (how: number) => { throw new Exit(how); },
    serve: () => {},
    switch_to: new WebAssembly.Suspending((prev: number, next: number) => new Promise<void>((resolve, reject) => { parked.set(prev, { resolve, reject }); resume(next); })),
    switch_last: (next: number) => { resume(next); throw DEAD; },
    task_free: (task: number) => { // as in kernel.ts
      const left = parked.get(task);
      if (left) { parked.delete(task); left.reject(DEAD); }
    },
    idle: (ms: number) => { idles[0]++; rest.sleep(); Atomics.wait(i32, pending, 0, ms < 0 ? Infinity : ms); rest.wake(); },
    yield: () => {},
  });
  const k = (await WebAssembly.instantiate(d.kernelModule, { env: { memory }, host: host as WebAssembly.ModuleImports, cpu })).exports as Exports;
  flag = Number(k.wasm_host_calls.value) >> 2;
  pending0 = Number(k.wasm_irq_pending.value) >> 2;
  pending = pending0 + n * 16;
  taskEntry = WebAssembly.promising(k.wasm_task_entry);
  post({ ready: true });
  rest.sleep();
  Atomics.wait(box, 3, 0);
  rest.wake();
  skew = clockSkew(box, args) + d.clockOffset;
  if (d.jit === false) cpu.a64_jit_config(0, 0);
  // until the kernel starts this CPU (cpu_start in kernel.ts)
  rest.sleep();
  for (let at = 4; at !== 5; at = Atomics.load(box, 3)) Atomics.wait(box, 3, at);
  rest.wake();
  WebAssembly.promising(k.wasm_secondary)(n).catch(fail);
}
