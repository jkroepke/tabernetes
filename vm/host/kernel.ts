// The host of the wasm kernel: it makes the memory, loads the CPU of user mode (an AArch64
// emulator, cpu/) and vmlinux.wasm into it and gives the kernel what a machine would: a
// console, clocks, interrupts, and a stack per task (JavaScript Promise Integration).
//
// Runs in Node.js 24.20+ and in a worker of a browser; no Node.js API in here.

import { aheadHost } from "./ahead.ts";
import { jitHost } from "./jit.ts";
import { changed, clock, naps, say, sleeper } from "./kernelworker.ts";
import type { CPUAnswer } from "./kernelworker.ts";
import type { CompilerPort, Device, Exports, ModuleSource, Snapshot } from "./types.ts";

const PAGE = 65536;
const MIN_RAM = 128 * 2 ** 20;
const SNAP_PAGE = 4096;
const IRQ_CONSOLE = 1;
const CPU_END = 0x01000000;  // A64_CPU_END of a64_cpu.h
const CPU_TABLES = 512;      // A64_CPU_TABLES of a64_cpu.h, in pages
const CPU_CTL = 0xfd0000;    // SMP_AREA of cpu/src/layout.rs
// ms that a busy kernel keeps what its devices put off (defer)
const LATER = 0.2;
// ms that CPU 0 of several sleeps between two turns of the event loop, for a timer that is due soon
const NAP = 0.2;

class Exit extends Error {
  declare how: number | string;
  constructor(how: number | string) { super("exit " + how); this.how = how; }
}
// thrown through the wasm frames of a task that has exited, to unwind its stack
const DEAD = { dead: true };

export interface BootOptions {
  /** the CPU of user mode; without it the kernel boots, but no user code runs */
  cpu?: ModuleSource;
  /** vmlinux.wasm */
  vmlinux: ModuleSource;
  /** bytes of RAM (the linear memory from 0; the CPU and the kernel image are in it) */
  memory: number;
  /**
   * bytes up to which the RAM can grow (the sysctl vm.ram_limit of the kernel); at least memory, its
   * default. The browser backs only what the kernel writes, and the kernel takes RAM only when it needs it.
   */
  reserve?: number;
  cmdline: string;
  /** cpio */
  initrd?: Uint8Array;
  /** console output */
  write: (bytes: Uint8Array, fd: number) => void;
  jit?: boolean;
  /** how many instructions of a page the interpreter runs until it is compiled */
  jitThreshold?: number;
  /** calls of a64_jit_config (to measure) */
  jitConfig?: [number, number][];
  /** a module of the JIT could not be made */
  onJitError?: (error: unknown, code: Uint8Array) => void;
  /**
   * the way to another thread that compiles the hot pages of the programs (compileFor of ahead.ts); not
   * with several CPUs
   */
  compiler?: CompilerPort;
  /**
   * gets the memory when PID 1 asks for a snapshot (system call 244); that kernel ends then (done
   * resolves with "snapshot")
   */
  onSnapshot?: (snapshot: Snapshot) => void;
  /**
   * start from it instead of a boot: the system call returns 1. It fits the vmlinux and the memory size
   * that made it; cmdline and initrd are in it.
   */
  snapshot?: Snapshot;
  /** for a kernel with CONFIG_SMP (../smp.mjs): its memory is a shared one, and cpu is the module of its file */
  smp?: {
    /**
     * how many CPUs the machine has. With more than one, the page (or its frame) must be cross-origin
     * isolated, and an Arm computer must have the atomic instructions of Armv8.1
     */
    cpus: number;
    /** makes a worker that runs kernelworker.ts */
    worker?: () => Worker;
  };
  /**
   * each is called with {memory, raise(irq), defer(fn)} and returns the imports of its driver (module
   * "host"); see tabfs.ts, net.ts, podline.ts. defer: fn runs when the kernel gives the thread away next,
   * at the latest a moment later
   */
  devices?: Device[];
  /** more functions for the kernel, or others */
  host?: Record<string, unknown>;
  /** the kernel is idle without a timer */
  idle?: () => void;
  /** gets each call of the host */
  trace?: (name: string, args: unknown[]) => void;
}
export interface KernelStats {
  switches: number; tasks: number; idles: number; yields: number; modules: number; moduleBytes: number;
  /** of the devices, by other CPUs */
  calls?: number;
}
/** The worker of another CPU, of the browser or of Node.js. */
type CPUWorker = Worker & { on?(event: "message" | "error", listener: (value: any) => void): void; unref?(): void };
/** A machine that boot() started. */
export type Kernel = Awaited<ReturnType<typeof boot>>;

export async function boot(o: BootOptions) {
  // Behind the RAM of the kernel: the decoded instructions of each CPU, and the compiled code that
  // several CPUs share. Only what a CPU uses of them takes memory.
  const cpus = o.smp?.cpus ?? 1, several = cpus > 1, tables = CPU_TABLES * (several ? cpus + 1 : 1);
  let ramPages = Math.min(Math.ceil(Math.max(o.memory, o.reserve ?? 0) / PAGE), 65536 - tables), memory: WebAssembly.Memory | undefined;
  while (!memory) {
    try {
      memory = new WebAssembly.Memory({ initial: ramPages + tables, maximum: ramPages + tables, shared: Boolean(o.smp) });
    } catch (e) {
      // Windows counts a memory in full at once, and may not have that much left
      if (!(e instanceof RangeError) || ramPages * PAGE <= MIN_RAM) throw e;
      ramPages = Math.ceil(ramPages * 3 / 4);
    }
  }
  const ramEnd = ramPages * PAGE, tablesOf = (n: number) => ramEnd + n * CPU_TABLES * PAGE;
  const stats: KernelStats = { switches: 0, tasks: 0, idles: 0, yields: 0, modules: 0, moduleBytes: 0 };
  const u8 = new Uint8Array(memory.buffer), u32 = new Uint32Array(memory.buffer);

  // What a device puts off until the kernel gives the thread away (idle, yield), so that the
  // work of one run of the kernel is one piece: a network card sends the frames of a run in
  // one message. A kernel that stays busy reads the clock all the time, and that does it too,
  // LATER ms after the first one asked.
  const later: (() => void)[] = [];
  let laterAt = Infinity;
  const runLater = () => {
    laterAt = Infinity;
    for (const fn of later.splice(0)) fn();
  };
  const defer = (fn: () => void) => {
    if (!later.length) {
      laterAt = performance.now() + LATER;
      // the kernel waits in the event loop: what asks is a handler of the host, and it is done after it
      if (wake || turn) queueMicrotask(() => { if (later.length) runLater(); });
    }
    later.push(fn);
  };

  // the clock of the kernel goes on where the snapshot stopped
  const clockOffset = o.snapshot ? o.snapshot.clock - performance.now() : 0;
  // programs read it all the time, and to get `performance` from the global object takes as long as now() does
  const timer = performance;
  const now = () => {
    const t = timer.now();
    if (t >= laterAt) runLater();
    return t + clockOffset;
  };

  const compile = (m: ModuleSource) => m instanceof WebAssembly.Module ? m : WebAssembly.compile(m);
  const [cpuModule, kernelModule] = await Promise.all([o.cpu ? compile(o.cpu) : null, compile(o.vmlinux)]);

  // --- the CPU of user mode ---
  let cpu: Exports, ahead: ReturnType<typeof aheadHost> | undefined;
  if (cpuModule) {
    const jit = jitHost(memory, o.onJitError);
    if (o.compiler && !several) ahead = aheadHost(memory, cpuModule, o.compiler, jit);
    const instance = await WebAssembly.instantiate(cpuModule, {
      env: { memory, base: 0 },
      cpu: {
        now,
        jit: (code: number, len: number, slot: number) => {
          const ok = jit.jit(code, len, slot);
          stats.modules = jit.modules; stats.moduleBytes = jit.bytes;
          return ok;
        },
        ahead: ahead?.ahead ?? (() => {}),
        ready: ahead?.ready ?? (() => 0),
        known: ahead?.known ?? (() => 0),
        turn: new WebAssembly.Suspending(() => { if (later.length) runLater(); return nextTurn(); }),
        nap: naps(new Int32Array(memory.buffer)),
        log: (ptr: number, len: number) => o.write(u8.slice(ptr, ptr + len), 2),
      },
    });
    cpu = instance.exports;
    jit.table = cpu.__indirect_function_table;
    if (!cpu.a64_tables) throw new Error("a64-cpu.wasm is of an older version than the page (from the cache of the browser?)");
    cpu.a64_tables(tablesOf(0));
    if (several) cpu.a64_shared(tablesOf(cpus));
    if (ahead) {
      cpu.a64_ahead(1);
      o.compiler!.onerror = () => cpu.a64_ahead(0);
    }
  }
  else {
    // enough for a boot up to the first user program
    const never = (name: string) => () => { throw new Error(`${name}: no CPU of user mode`); };
    const info = CPU_END - 4096;
    cpu = {
      a64_init: () => 1, a64_info: () => info, a64_run: never("a64_run"), a64_set_space: never("a64_set_space"),
      a64_flush_all: () => {}, a64_flush_asid: () => {}, a64_flush_range: () => {}, a64_code_changed: () => {},
    };
  }
  if (o.jit === false) cpu.a64_jit_config?.(0, 0);
  if (o.jitThreshold) cpu.a64_jit_config?.(1, o.jitThreshold);
  for (const [key, value] of o.jitConfig ?? []) cpu.a64_jit_config?.(key, value);

  // --- tasks: one stack of the engine per task ---
  const parked = new Map<number, { resolve(): void; reject(why: unknown): void }>();  // task -> resolve and reject of its switch_to
  let died: (why: unknown) => void;                  // rejects the promise of boot()'s result
  const fail = (e: unknown) => { if (e !== DEAD) died(e); };
  const input: Uint8Array[] = [];          // console input
  let wake: (() => void) | null = null;           // resolve of the idle task
  let irqPending = 0;        // address of wasm_irq_pending
  let halted = false;        // halt(): no task goes on
  const born = clock(), slept: BigInt64Array[] = [new BigInt64Array(2)], rest = sleeper(slept[0]); // by CPU
  let most = 0;              // of busy()
  const never = () => new Promise<void>(() => {});
  const raise = (irq: number) => {
    if (halted) return;
    if (several) Atomics.or(u32, irqPending >> 2, 1 << irq);
    else u32[irqPending >> 2] |= 1 << irq;
    if (wake) { const w = wake; wake = null; w(); }
  };
  const channel = new MessageChannel();
  let turn: (() => void) | null = null;
  // an open MessageChannel keeps Node.js alive: only while a turn is awaited
  const turned = () => { const t = turn; turn = null; channel.port1.unref?.(); t?.(); };
  channel.port1.onmessage = turned;
  channel.port1.unref?.();
  const nextTurn = () => new Promise<void>((resolve) => {
    turn = resolve;
    // Node.js reads what another thread sent only once the messages of this one are done
    if (ahead && globalThis.setImmediate) { setImmediate!(turned); return; }
    channel.port1.ref?.();
    channel.port2.postMessage(0);
  });

  // CPU 0 waits in the event loop: another CPU wakes it with an interrupt, or with a call of a device
  const i32 = new Int32Array(memory.buffer);
  let watching = false;
  const watch = () => {
    if (watching) return;
    const w = Atomics.waitAsync(i32, irqPending >> 2, 0);
    const go = () => { watching = false; if (halted) return; host.serve(); if (wake) { const f = wake; wake = null; f(); } };
    if (!w.async) { queueMicrotask(go); return; }
    watching = true;
    void w.value.then(go);
  };

  let taskEntry: () => Promise<unknown>; // eslint-disable-line prefer-const -- set once the kernel is there
  const resume = (next: number) => {
    const go = parked.get(next);
    if (go) { parked.delete(next); go.resolve(); }
    else {
      stats.tasks++;
      // on a stack of its own, after the caller is suspended. The engine may have no memory for
      // the stack: that throws here, and does not reject the promise of the call. That promise needs its
      // catch at once: a microtask later the next task runs, and a worker that ends in it leaves DEAD uncaught
      void Promise.resolve().then(() => taskEntry().catch(fail)).catch(fail);
    }
  };
  // Pointers are i32 here: the kernel is wasm64 lowered to a 32-bit memory, and it casts them
  const host: Record<string, any> = {
    write: (fd: number, ptr: number, len: number) => { o.write(u8.slice(ptr >>> 0, (ptr >>> 0) + len), fd); },
    read: (ptr: number, len: number) => {
      let n = 0;
      ptr >>>= 0;
      while (n < len && input.length) {
        const chunk = input[0], take = Math.min(len - n, chunk.length);
        u8.set(chunk.subarray(0, take), ptr + n);
        n += take;
        if (take === chunk.length) input.shift(); else input[0] = chunk.subarray(take);
      }
      return n;
    },
    now,
    realtime: () => Date.now(),
    random: (ptr: number, len: number) => { ptr >>>= 0; for (let i = 0; i < len; i += 65536) u8.set(crypto.getRandomValues(new Uint8Array(Math.min(len - i, 65536))), ptr + i); },
    exit: (how: number) => { throw new Exit(how); },
    // The memory above the CPU, without the pages of zeroes: the CPU of a start from it is new.
    // The kernel that asked has given up its threads and ends here.
    snapshot: () => {
      const pages: number[] = [];
      for (let at = CPU_END; at < ramEnd; at += SNAP_PAGE) {
        const words = new BigUint64Array(memory.buffer, at, SNAP_PAGE / 8);
        if (words.some((w) => w !== 0n)) pages.push(at);
      }
      const data = new Uint8Array(pages.length * SNAP_PAGE);
      pages.forEach((at, i) => data.set(u8.subarray(at, at + SNAP_PAGE), i * SNAP_PAGE));
      o.onSnapshot?.({ memory: ramEnd, clock: now(), pages: new Uint32Array(pages), data });
      throw new Exit("snapshot");
    },
    switch_to: new WebAssembly.Suspending((prev: number, next: number) => halted ? never() : new Promise<void>((resolve, reject) => {
      stats.switches++;
      parked.set(prev, { resolve, reject });
      resume(next);
    })),
    // the caller has exited: its stack ends here, and the engine can use it for another task
    switch_last: (next: number) => {
      stats.switches++;
      resume(next);
      throw DEAD;
    },
    // a stack that waits stays in the engine for ever, also when nobody can resume it: it has to unwind
    task_free: (task: number) => {
      const left = parked.get(task);
      if (left) { parked.delete(task); left.reject(DEAD); }
    },
    idle: new WebAssembly.Suspending((ms: number) => {
      stats.idles++;
      if (halted) return never();
      if (later.length) runLater();
      if (several) {
        host.serve();
        if (Atomics.load(i32, irqPending >> 2)) return undefined;
        watch();
        // a call that came before the wait: it may have raised an interrupt, or put something off
        host.serve();
        if (later.length) runLater();
        if (Atomics.load(i32, irqPending >> 2)) return undefined;
      }
      // short waits: one turn of the event loop, timers of the host are too coarse
      if (ms >= 0 && ms < 2) {
        if (several) { rest.sleep(); Atomics.wait(i32, irqPending >> 2, 0, Math.min(ms, NAP)); rest.wake(); }
        return nextTurn();
      }
      return new Promise<void>((resolve) => {
        let timer: ReturnType<typeof setTimeout>;
        rest.sleep();
        wake = () => { clearTimeout(timer); rest.wake(); resolve(); };
        if (ms >= 0) timer = setTimeout(() => { if (wake) { const w = wake; wake = null; w(); } }, ms);
        else o.idle?.();
      });
    }),
    yield: new WebAssembly.Suspending(() => {
      stats.yields++;
      if (halted) return never();
      if (later.length) runLater();
      return nextTurn();
    }),
    ...o.host,
  };

  for (const device of o.devices ?? []) Object.assign(host, device({ memory, raise, defer }));
  // a driver without its device: every call fails with ENODEV
  for (const i of WebAssembly.Module.imports(kernelModule)) {
    if (i.module === "host" && i.kind === "function" && !(i.name in host)) host[i.name] = () => -19;
  }

  if (o.trace) {
    for (const [n, f] of Object.entries(host)) {
      if (typeof f === "function") host[n] = (...a: unknown[]) => { o.trace!(n, a); return f(...a); };
    }
  }

  // --- the other CPUs: each is one more instance of the kernel, in a worker (kernelworker.ts) ---
  const cpuWorkers: CPUWorker[] = [];
  const importNames = WebAssembly.Module.imports(kernelModule).filter((i) => i.module === "host").map((i) => i.name);
  let callFlag = 0, boxes: SharedArrayBuffer;
  if (several) {
    boxes = new SharedArrayBuffer(4096);
    for (let n = 1; n < cpus; n++) slept.push(new BigInt64Array(boxes, n * 256 + 152, 2));
    host.cpu_start = (n: number) => {
      const box = new Int32Array(boxes, n * 256, 4);
      Atomics.store(box, 3, 5);
      Atomics.notify(box, 3);
    };
    // the calls of devices, for which the others wait
    host.serve = () => {
      if (!Atomics.exchange(i32, callFlag, 0)) return;
      for (let n = 1; n < cpus; n++) {
        const box = new Int32Array(boxes, n * 256, 4), args = new Float64Array(boxes, n * 256 + 16, 16);
        if (Atomics.load(box, 0) !== 1) continue;
        stats.calls = (stats.calls ?? 0) + 1;
        const types = box[2], a = Array.from(args.subarray(0, types & 255), (v, i) => types >> (8 + i) & 1 ? BigInt(v) : v);
        const r = host[importNames[box[1]]](...a);
        args[15] = Number(r ?? 0);
        box[2] = typeof r === "bigint" ? 1 : 0;
        Atomics.store(box, 0, 0);
        Atomics.notify(box, 0);
      }
    };
    // Each worker asks for the time until it knows how far its clock is off (clockSkew). All of them are there
    // before the first one asks: while their threads start, they take the cores, and the answers come late.
    const tellTime = (n: number) => {
      const box = new Int32Array(boxes, n * 256, 4), answer = new Float64Array(boxes, n * 256 + 16, 1);
      let said = 1;
      Atomics.store(box, 3, said);
      Atomics.notify(box, 3);
      while (changed(box, 3, said) !== 4) {
        answer[0] = performance.now();
        say(box, 3, said = 3);
      }
    };
    await Promise.all(Array.from({ length: cpus - 1 }, async (_, i) => {
      const w = o.smp!.worker!() as CPUWorker;
      cpuWorkers.push(w);
      const ready = new Promise<void>((resolve, reject) => {
        // before the kernel starts, and after that
        const failed = (why: unknown) => { const e = new Error(`CPU ${i + 1}: ${why}`); reject(e); died?.(e); };
        const on = (d: CPUAnswer) => {
          if (d.ready) resolve();
          else if ("exit" in d) died?.(new Exit(d.exit!));
          else failed(d.error);
        };
        if (w.on) { w.on("message", (d) => { on(d); w.unref!(); }); w.on("error", failed); }
        else { w.onmessage = (e) => on(e.data); w.onerror = (e) => failed(e?.message ?? "its worker failed"); }
      });
      w.postMessage({ memory, cpuModule, kernelModule, cpu: i + 1, tables: tablesOf(i + 1), shared: tablesOf(cpus), boxes, imports: importNames, info0: cpu.a64_info(), jit: o.jit, clockOffset });
      await ready;
    }));
    for (let n = 1; n < cpus; n++) tellTime(n);
  }

  // The data of a kernel with CONFIG_SMP is not in segments, which every instance would write
  // (smp.mjs): [address u32, length u32, bytes] of each.
  for (const data of WebAssembly.Module.customSections(kernelModule, "data")) {
    const v = new DataView(data);
    for (let at = 0; at < data.byteLength;) {
      const to = v.getUint32(at, true), len = v.getUint32(at + 4, true);
      u8.set(new Uint8Array(data, at + 8, len), to);
      at += 8 + len;
    }
  }
  const k = (await WebAssembly.instantiate(kernelModule, { env: { memory }, host, cpu })).exports as Exports;
  // exported addresses are i64 globals of the wasm64 kernel
  irqPending = Number(k.wasm_irq_pending.value);
  if (k.wasm_host_calls) callFlag = Number(k.wasm_host_calls.value) >> 2;
  k.wasm_cpu0?.();
  taskEntry = WebAssembly.promising(k.wasm_task_entry);

  const done = new Promise<number | string>((resolve, reject) => {
    died = (e) => { if (e instanceof Exit) resolve(e.how); else reject(e); };
  });
  const vm = {
    done, stats, memory, cpu, kernel: k,
    /** the calls of the host that this kernel knows */
    imports: new Set(importNames),
    /**
     * Stops the kernel for good, between two instructions of nobody: every task stays where it
     * waits or gives the CPU away next (at the latest after 5 ms of user code), and the memory
     * goes with the last reference to this object.
     */
    halt() {
      halted = true;
      // CPU 0 may go on for a moment, and wait for another one: they end once it is in the event loop
      if (several) setTimeout(() => { for (const w of cpuWorkers) w.terminate(); Atomics.notify(i32, irqPending >> 2); });
      wake = null;
      turn = null;
      later.length = 0;
      laterAt = Infinity;
      parked.clear();
      channel.port1.close();
    },
    /** console input */
    input(bytes: Uint8Array) { input.push(bytes); raise(IRQ_CONSOLE); },
    /** each CPU of o.smp: millions of instructions, the ones of them in compiled code, the modules
     * that it made and their bytes, the ones that it took from another CPU, how often it waited
     * for a flush of another CPU, and the turns of that loop (Ctl in cpu/src/smp.rs), and how often it slept */
    cpuStats() {
      return [0, ...cpuWorkers.map((_, i) => i + 1)].map((c) => {
        const [, info, modules, ran, waits, spins, taken] = u32.subarray((c * CPU_END + CPU_CTL) >> 2);
        const millions = (at: number) => Math.round(Number(new BigUint64Array(memory.buffer, at, 1)[0]) / 1e6);
        return { cpu: c, minstr: millions(info + 32), compiled: millions(ran), modules: u32[modules >> 2], moduleBytes: u32[(modules >> 2) + 1], taken, waits, spins, idles: c ? new Int32Array(boxes, c * 256 + 144, 1)[0] : stats.idles };
      });
    },
    /**
     * ms that the threads of all CPUs worked since the start. The kernel does not know it: it counts what
     * runs at its tick, and takes the short waits, in which the thread turns the event loop, for sleep.
     */
    busy() {
      const now = clock();
      const sum = slept.reduce((ms, at) => {
        const since = Number(Atomics.load(at, 1));
        return ms + now - born - Number(Atomics.load(at, 0)) / 1000 - (since ? now - since / 1000 : 0);
      }, 0);
      return (most = Math.max(most, sum));
    },
    /** instructions of user code that ran */
    get icount() { return cpu.a64_info ? Number(new BigUint64Array(memory.buffer, cpu.a64_info() + 32, 1)[0]) : 0; },
  };

  // the CPU that ended the machine may be another one, and CPU 0 would wait for its timers forever
  if (several) void done.catch(() => {}).then(() => vm.halt());

  if (o.snapshot) {
    const { pages, data } = o.snapshot;
    if (o.snapshot.memory !== ramEnd) throw new Error("the snapshot is of another memory size");
    // the instantiation wrote the data of the kernel image: a page of it that is not in the snapshot was zero
    u8.fill(0, CPU_END, Number(k.__heap_base.value));
    for (let i = 0; i < pages.length; i++) u8.set(data.subarray(i * SNAP_PAGE, (i + 1) * SNAP_PAGE), pages[i]);
    WebAssembly.promising(k.wasm_resume)().catch(fail);
    return vm;
  }

  // The initramfs goes behind the kernel image, and behind that the command line, which the kernel
  // copies: nothing is at the end of the RAM, which most machines never use.
  const ram = o.memory < ramEnd ? ` ram=${o.memory}` : "";
  const enc = new TextEncoder().encode(o.cmdline + ram + (k.wasm_cpu0 ? ` wasm.cpus=${cpus}` : "") + "\0");
  const initrd = o.initrd ?? new Uint8Array(0), initrdAt = Math.ceil(Number(k.__heap_base.value) / 4096) * 4096;
  const cmdlineAt = initrdAt + Math.ceil(initrd.length / 4096) * 4096;
  u8.set(initrd, initrdAt);
  u8.set(enc, cmdlineAt);
  k.wasm_boot_params(BigInt(ramEnd), BigInt(cmdlineAt), BigInt(initrd.length ? initrdAt : 0), BigInt(initrd.length));

  WebAssembly.promising(k.wasm_boot)().catch(fail);
  return vm;
}
