// The host of the first wasm kernel (wasm32, the i386 user ABI, v86 as the CPU of user mode):
// kernel.mjs as it was before the 64-bit kernel with the arm64 CPU. The devices (p9.mjs,
// net.mjs, podline.mjs) are developed and measured with it until linux/arm64 pods start; it
// goes away with the i386 kernel.
//
// The host of the wasm kernel: it makes the memory, loads v86.wasm (the CPU of user mode)
// and vmlinux.wasm into it and gives the kernel what a machine would: a console, clocks,
// interrupts, and a stack per task (JavaScript Promise Integration).
//
// Runs in Node.js 24+ and in a worker of a browser; no Node.js API in here.

const WASM_TABLE_SIZE = 3000, WASM_TABLE_OFFSET = 1024;  // the JIT of v86
const PAGE = 65536;
const IRQ_CONSOLE = 1;

class Exit extends Error {
  constructor(how) { super("exit " + how); this.how = how; }
}
// thrown through the wasm frames of a task that has exited, to unwind its stack
const DEAD = { dead: true };

/**
 * @param {object} o
 * @param {BufferSource|WebAssembly.Module} o.v86 v86-user.wasm (v86 linked with --import-memory)
 * @param {BufferSource|WebAssembly.Module} o.vmlinux vmlinux.wasm
 * @param {number} o.memory bytes of RAM (the linear memory from 0; v86 and the kernel image are in it)
 * @param {string} o.cmdline
 * @param {Uint8Array} [o.initrd] cpio
 * @param {(bytes: Uint8Array) => void} o.write console output
 * @param {boolean} [o.jit]
 * @param {Array<Function>} [o.devices] each is called with {memory, raise(irq)} and returns
 *   the imports of its driver (module "host"); see p9.mjs, net.mjs, blk.mjs
 */
export async function boot(o) {
  const ramPages = Math.ceil(o.memory / PAGE);
  // v86 allocates (the JIT) with memory.grow, above the RAM
  const memory = new WebAssembly.Memory({ initial: ramPages, maximum: 65536 });
  const table = new WebAssembly.Table({ element: "anyfunc", initial: WASM_TABLE_SIZE + WASM_TABLE_OFFSET });
  const stats = { switches: 0, tasks: 0, idles: 0, yields: 0, modules: 0, moduleBytes: 0 };

  let u8 = new Uint8Array(memory.buffer), u32 = new Uint32Array(memory.buffer);
  const views = () => { if (u8.buffer !== memory.buffer) { u8 = new Uint8Array(memory.buffer); u32 = new Uint32Array(memory.buffer); } };

  // --- v86 ---
  const never = (name) => () => { throw new Error(`v86: ${name} in user mode`); };
  const pending = [];  // modules that the JIT generated; instantiated by host.jit
  let jitPendingAt = 0;
  const env = {
    memory,
    __indirect_function_table: table,
    microtick: () => performance.now(),
    get_rand_int: () => Math.random() * 0x100000000 | 0,
    stop_idling: () => {}, cpu_event_halt: never("hlt"), run_hardware_timers: never("timers"),
    jit_clear_func: (i) => table.set(i + WASM_TABLE_OFFSET, null),
    // v86 calls this with the JIT locked: the module is finished when user_run has returned
    codegen_finalize: (index, start, state, ptr, len) => {
      views();
      pending.push([index, start, state, u8.slice(ptr >>> 0, (ptr >>> 0) + (len >>> 0))]);
      u32[jitPendingAt >> 2] = 1;
    },
    console_log_from_wasm: (ptr, len) => { views(); console.error(text(u8.subarray(ptr >>> 0, (ptr >>> 0) + (len >>> 0)))); },
    log_from_wasm: () => {}, dbg_trace_from_wasm: () => {}, abort: never("abort"), cpu_exception_hook: () => false,
  };
  for (const n of ["io_port_read8", "io_port_read16", "io_port_read32", "io_port_write8", "io_port_write16", "io_port_write32",
    "mmap_read8", "mmap_read32", "mmap_write8", "mmap_write16", "mmap_write32", "mmap_write64", "mmap_write128"]) env[n] = never(n);
  // a page compiles the two once and gives the modules to the worker of every pod
  const compiled = (m) => (m instanceof WebAssembly.Module ? m : WebAssembly.compile(m));
  const [v86Module, kernelModule] = await Promise.all([compiled(o.v86), compiled(o.vmlinux)]);
  const x = (await WebAssembly.instantiate(v86Module, { env })).exports;
  const jitImports = { m: memory };
  for (const [k, v] of Object.entries(x)) if (!k.startsWith("_") && !k.startsWith("zstd") && !k.endsWith("_js")) jitImports[k] = v;
  x.rust_init();
  x.reset_cpu();
  // physical addresses are addresses of the linear memory
  x.user_set_memory(0, ramPages * PAGE);
  if (o.jit === false) x.set_jit_config(0, 1);
  x.user_init();

  // --- tasks: one stack of the engine per task ---
  const parked = new Map();  // task -> resolve of its switch_to
  let k; // eslint-disable-line prefer-const -- exports of the kernel
  let died;                  // rejects the promise of boot()'s result
  const fail = (e) => { if (e !== DEAD) died(e); };
  const input = [];          // console input
  let wake = null;           // resolve of the idle task
  const raise = (irq) => {
    views();
    u32[k.wasm_irq_pending.value >> 2] |= 1 << irq;
    if (wake) { const w = wake; wake = null; w(); }
  };
  const channel = new MessageChannel();
  let turn = null;
  // an open MessageChannel keeps Node.js alive: only while a turn is awaited
  channel.port1.onmessage = () => { const t = turn; turn = null; channel.port1.unref?.(); t?.(); };
  channel.port1.unref?.();
  const nextTurn = () => new Promise((resolve) => { turn = resolve; channel.port1.ref?.(); channel.port2.postMessage(0); });

  const resume = (next) => {
    const go = parked.get(next);
    if (go) { parked.delete(next); go(); }
    else {
      stats.tasks++;
      // on a stack of its own, after the caller is suspended
      queueMicrotask(() => taskEntry().catch(fail));
    }
  };
  const host = {
    write: (fd, ptr, len) => { views(); o.write(u8.slice(ptr, ptr + len), fd); },
    read: (ptr, len) => {
      let n = 0;
      views();
      while (n < len && input.length) {
        const chunk = input[0], take = Math.min(len - n, chunk.length);
        u8.set(chunk.subarray(0, take), ptr + n);
        n += take;
        if (take === chunk.length) input.shift(); else input[0] = chunk.subarray(take);
      }
      return n;
    },
    now: () => performance.now(),
    realtime: () => Date.now(),
    random: (ptr, len) => { views(); for (let i = 0; i < len; i += 65536) crypto.getRandomValues(u8.subarray(ptr + i, ptr + Math.min(len, i + 65536))); },
    exit: (how) => { throw new Exit(how); },
    jit: () => {
      for (const [index, start, state, code] of pending.splice(0)) {
        const f = new WebAssembly.Instance(new WebAssembly.Module(code), { e: jitImports }).exports.f;
        table.set(index + WASM_TABLE_OFFSET, f);
        x.codegen_finalize_finished(index, start, state);
        stats.modules++; stats.moduleBytes += code.length;
      }
    },
    switch_to: new WebAssembly.Suspending((prev, next) => new Promise((resolve) => {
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
      // short waits: one turn of the event loop, timers of the host are too coarse
      if (ms >= 0 && ms < 2) return nextTurn();
      return new Promise((resolve) => {
        let timer;
        wake = () => { clearTimeout(timer); resolve(); };
        if (ms >= 0) timer = setTimeout(() => { if (wake) { wake = null; resolve(); } }, ms);
        else o.idle?.();
      });
    }),
    yield: new WebAssembly.Suspending(() => { stats.yields++; return nextTurn(); }),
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

  const v86 = {};
  for (const n of ["user_run", "user_set_cr3", "user_flush_tlb", "user_invlpg", "get_eflags", "user_set_eflags",
    "user_fxsave", "user_fxrstor", "update_state_flags", "jit_dirty_cache"]) v86[n] = x[n];

  k = (await WebAssembly.instantiate(kernelModule, { env: { memory }, host, v86 })).exports;
  jitPendingAt = k.wasm_jit_pending.value;
  const taskEntry = WebAssembly.promising(k.wasm_task_entry);

  // the command line and the initramfs go to the top of the RAM
  const enc = new TextEncoder().encode(o.cmdline + "\0");
  let top = ramPages * PAGE;
  const initrd = o.initrd ?? new Uint8Array(0);
  top = (top - initrd.length) & ~4095;
  const initrdAt = top;
  views();
  u8.set(initrd, initrdAt);
  top -= 4096;
  u8.set(enc, top);
  k.wasm_boot_params(ramPages * PAGE, top, initrd.length ? initrdAt : 0, initrd.length, o.hwcap ?? 0);

  const done = new Promise((resolve, reject) => {
    died = (e) => { if (e instanceof Exit) resolve(e.how); else reject(e); };
  });
  WebAssembly.promising(k.wasm_boot)().catch(fail);

  return {
    done, stats, memory, v86: x, kernel: k,
    /** console input */
    input(bytes) { input.push(bytes); raise(IRQ_CONSOLE); },
  };
}

function text(bytes) { return new TextDecoder().decode(bytes); }
