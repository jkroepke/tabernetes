// The host of the wasm kernel: it makes the memory, loads the CPU of user mode (an AArch64
// emulator, cpu/) and vmlinux.wasm into it and gives the kernel what a machine would: a
// console, clocks, interrupts, and a stack per task (JavaScript Promise Integration).
//
// Runs in Node.js 24+ and in a worker of a browser; no Node.js API in here.

const PAGE = 65536;
const SNAP_PAGE = 4096;
const IRQ_CONSOLE = 1;
const CPU_END = 0x01000000;  // A64_CPU_END of a64_cpu.h

class Exit extends Error {
  constructor(how) { super("exit " + how); this.how = how; }
}
// thrown through the wasm frames of a task that has exited, to unwind its stack
const DEAD = { dead: true };

/**
 * @param {object} o
 * @param {BufferSource | WebAssembly.Module} [o.cpu] the CPU of user mode; without it the kernel boots, but no user code runs
 * @param {BufferSource | WebAssembly.Module} o.vmlinux vmlinux.wasm
 * @param {number} o.memory bytes of RAM (the linear memory from 0; the CPU and the kernel image are in it)
 * @param {string} o.cmdline
 * @param {Uint8Array} [o.initrd] cpio
 * @param {(bytes: Uint8Array, fd: number) => void} o.write console output
 * @param {boolean} [o.jit]
 * @param {number} [o.jitThreshold] jumps into a page until it is compiled
 * @param {(snapshot: object) => void} [o.onSnapshot] gets the memory when PID 1 asks for a snapshot
 *   (system call 244); that kernel ends then (done resolves with "snapshot")
 * @param {object} [o.snapshot] start from it instead of a boot: the system call returns 1.
 *   It fits the vmlinux and the memory size that made it; cmdline and initrd are in it.
 * @param {Array<Function>} [o.devices] each is called with {memory, raise(irq)} and returns
 *   the imports of its driver (module "host"); see tabfs.mjs, net.mjs, podline.mjs
 */
export async function boot(o) {
  const ramPages = Math.ceil(o.memory / PAGE);
  const memory = new WebAssembly.Memory({ initial: ramPages, maximum: ramPages });
  const stats = { switches: 0, tasks: 0, idles: 0, yields: 0, modules: 0, moduleBytes: 0 };
  const u8 = new Uint8Array(memory.buffer), u32 = new Uint32Array(memory.buffer);

  // the clock of the kernel goes on where the snapshot stopped
  const clockOffset = o.snapshot ? o.snapshot.clock - performance.now() : 0;
  const now = () => performance.now() + clockOffset;

  const compile = (m) => m instanceof WebAssembly.Module ? m : WebAssembly.compile(m);
  const [cpuModule, kernelModule] = await Promise.all([o.cpu ? compile(o.cpu) : null, compile(o.vmlinux)]);

  // --- the CPU of user mode ---
  let cpu;
  if (cpuModule) {
    let cpuTable; // eslint-disable-line prefer-const -- the import jit() uses it
    const instance = await WebAssembly.instantiate(cpuModule, {
      env: { memory },
      cpu: {
        now,
        // the bytes of a module with the export "f", for the slot of the table of the CPU
        jit: (code, len, slot) => {
          try {
            const mod = new WebAssembly.Module(u8.subarray(code, code + len));
            const f = new WebAssembly.Instance(mod, { env: { memory, table: cpuTable }, cpu: cpu }).exports.f;
            if (slot >= cpuTable.length) cpuTable.grow(slot + 1024 - cpuTable.length);
            cpuTable.set(slot, f);
            stats.modules++; stats.moduleBytes += len;
            return 1;
          }
          catch (e) {
            o.onJitError?.(e);
            return 0;
          }
        },
        log: (ptr, len) => o.write(u8.slice(ptr, ptr + len), 2),
      },
    });
    cpu = instance.exports;
    cpuTable = cpu.__indirect_function_table ?? cpu.table;
  }
  else {
    // enough for a boot up to the first user program
    const never = (name) => () => { throw new Error(`${name}: no CPU of user mode`); };
    const info = CPU_END - 4096;
    cpu = {
      a64_init: () => 1, a64_info: () => info, a64_run: never("a64_run"), a64_set_space: never("a64_set_space"),
      a64_flush_all: () => {}, a64_flush_asid: () => {}, a64_flush_range: () => {}, a64_code_changed: () => {},
    };
  }
  if (o.jit === false) cpu.a64_jit_config?.(0, 0);
  if (o.jitThreshold) cpu.a64_jit_config?.(1, o.jitThreshold);

  // --- tasks: one stack of the engine per task ---
  const parked = new Map();  // task -> resolve of its switch_to
  let died;                  // rejects the promise of boot()'s result
  const fail = (e) => { if (e !== DEAD) died(e); };
  const input = [];          // console input
  let wake = null;           // resolve of the idle task
  let irqPending = 0;        // address of wasm_irq_pending
  let halted = false;        // halt(): no task goes on
  const never = () => new Promise(() => {});
  const raise = (irq) => {
    if (halted) return;
    u32[irqPending >> 2] |= 1 << irq;
    if (wake) { const w = wake; wake = null; w(); }
  };
  const channel = new MessageChannel();
  let turn = null;
  // an open MessageChannel keeps Node.js alive: only while a turn is awaited
  channel.port1.onmessage = () => { const t = turn; turn = null; channel.port1.unref?.(); t?.(); };
  channel.port1.unref?.();
  const nextTurn = () => new Promise((resolve) => { turn = resolve; channel.port1.ref?.(); channel.port2.postMessage(0); });

  let taskEntry; // eslint-disable-line prefer-const -- set once the kernel is there
  const resume = (next) => {
    const go = parked.get(next);
    if (go) { parked.delete(next); go(); }
    else {
      stats.tasks++;
      // on a stack of its own, after the caller is suspended
      queueMicrotask(() => taskEntry().catch(fail));
    }
  };
  // Pointers are i32 here: the kernel is wasm64 lowered to a 32-bit memory, and it casts them
  const host = {
    write: (fd, ptr, len) => { o.write(u8.slice(ptr >>> 0, (ptr >>> 0) + len), fd); },
    read: (ptr, len) => {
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
    random: (ptr, len) => { ptr >>>= 0; for (let i = 0; i < len; i += 65536) crypto.getRandomValues(u8.subarray(ptr + i, ptr + Math.min(len, i + 65536))); },
    exit: (how) => { throw new Exit(how); },
    // The memory above the CPU, without the pages of zeroes: the CPU of a start from it is new.
    // The kernel that asked has given up its threads and ends here.
    snapshot: () => {
      const pages = [];
      for (let at = CPU_END; at < u8.length; at += SNAP_PAGE) {
        const words = new BigUint64Array(memory.buffer, at, SNAP_PAGE / 8);
        if (words.some((w) => w !== 0n)) pages.push(at);
      }
      const data = new Uint8Array(pages.length * SNAP_PAGE);
      pages.forEach((at, i) => data.set(u8.subarray(at, at + SNAP_PAGE), i * SNAP_PAGE));
      o.onSnapshot?.({ memory: u8.length, clock: now(), pages: new Uint32Array(pages), data });
      throw new Exit("snapshot");
    },
    switch_to: new WebAssembly.Suspending((prev, next) => halted ? never() : new Promise((resolve) => {
      stats.switches++;
      parked.set(prev, resolve);
      resume(next);
    })),
    // the caller has exited: its stack ends here, and the engine can use it for another task
    switch_last: (next) => {
      stats.switches++;
      resume(next);
      throw DEAD;
    },
    task_free: (task) => { parked.delete(task); },
    idle: new WebAssembly.Suspending((ms) => {
      stats.idles++;
      if (halted) return never();
      // short waits: one turn of the event loop, timers of the host are too coarse
      if (ms >= 0 && ms < 2) return nextTurn();
      return new Promise((resolve) => {
        let timer;
        wake = () => { clearTimeout(timer); resolve(); };
        if (ms >= 0) timer = setTimeout(() => { if (wake) { wake = null; resolve(); } }, ms);
        else o.idle?.();
      });
    }),
    yield: new WebAssembly.Suspending(() => { stats.yields++; return halted ? never() : nextTurn(); }),
    ...o.host,
  };

  for (const device of o.devices ?? []) Object.assign(host, device({ memory, raise }));
  // a driver without its device: every call fails with ENODEV
  for (const i of WebAssembly.Module.imports(kernelModule)) {
    if (i.module === "host" && i.kind === "function" && !(i.name in host)) host[i.name] = () => -19;
  }

  if (o.trace) {
    for (const [n, f] of Object.entries(host)) {
      if (typeof f === "function") host[n] = (...a) => { o.trace(n, a); return f(...a); };
    }
  }

  const k = (await WebAssembly.instantiate(kernelModule, { env: { memory }, host, cpu })).exports;
  // exported addresses are i64 globals of the wasm64 kernel
  irqPending = Number(k.wasm_irq_pending.value);
  taskEntry = WebAssembly.promising(k.wasm_task_entry);

  const done = new Promise((resolve, reject) => {
    died = (e) => { if (e instanceof Exit) resolve(e.how); else reject(e); };
  });
  const vm = {
    done, stats, memory, cpu, kernel: k,
    /**
     * Stops the kernel for good, between two instructions of nobody: every task stays where it
     * waits or gives the CPU away next (at the latest after 5 ms of user code), and the memory
     * goes with the last reference to this object.
     */
    halt() {
      halted = true;
      wake = null;
      turn = null;
      parked.clear();
      channel.port1.close();
    },
    /** console input */
    input(bytes) { input.push(bytes); raise(IRQ_CONSOLE); },
    /** instructions of user code that ran */
    get icount() { return cpu.a64_info ? Number(new BigUint64Array(memory.buffer, cpu.a64_info() + 32, 1)[0]) : 0; },
  };

  if (o.snapshot) {
    const { pages, data } = o.snapshot;
    if (o.snapshot.memory !== u8.length) throw new Error("the snapshot is of another memory size");
    // the instantiation wrote the data of the kernel image: a page of it that is not in the snapshot was zero
    u8.fill(0, CPU_END, Number(k.__heap_base.value));
    for (let i = 0; i < pages.length; i++) u8.set(data.subarray(i * SNAP_PAGE, (i + 1) * SNAP_PAGE), pages[i]);
    WebAssembly.promising(k.wasm_resume)().catch(fail);
    return vm;
  }

  // the command line and the initramfs go to the top of the RAM
  const enc = new TextEncoder().encode(o.cmdline + "\0");
  let top = ramPages * PAGE;
  const initrd = o.initrd ?? new Uint8Array(0);
  top = (top - initrd.length) & ~4095;
  const initrdAt = top;
  u8.set(initrd, initrdAt);
  top -= 4096;
  u8.set(enc, top);
  k.wasm_boot_params(BigInt(ramPages * PAGE), BigInt(top), BigInt(initrd.length ? initrdAt : 0), BigInt(initrd.length));

  WebAssembly.promising(k.wasm_boot)().catch(fail);
  return vm;
}
