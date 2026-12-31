// SPDX-License-Identifier: MIT
// A tiny kernel in JavaScript for the tests of the AArch64 CPU: it loads the
// CPU module, keeps page tables in the format of a64_cpu.h, pages programs in
// on demand and answers the system calls that a static busybox needs. It is
// what the wasm kernel does with the CPU, as small as possible. No fork.
import { compiler } from "../../host/ahead.ts";
import { jitHost } from "../../host/jit.ts";

const latin1 = (s) => Uint8Array.from(s, (c) => c.charCodeAt(0) & 255);
const fromLatin1 = (b) => { let s = ""; for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode.apply(null, b.subarray(i, i + 8192)); return s; };

export const CPU_END = 16 << 20;
const TABLES = 32 << 20;      // A64_CPU_TABLES of a64_cpu.h
export const EV = { BUDGET: 0, PENDING: 1, SYSCALL: 2, FAULT: 3, UNDEF: 4, BRK: 5, ALIGN: 6, STEP: 7 };
export const PTE = { P: 1, W: 2, X: 4, A: 8, D: 16 };
export const REGS = { sp: 248, pc: 256, pstate: 264, tpidr: 272, fpcr: 280, fpsr: 284, v: 288, size: 800 };
const PAGE = 4096, JOIN = 4;
const PROT = { R: 1, W: 2, X: 4 };
const E = { NOENT: 2, BADF: 9, NOMEM: 12, FAULT: 14, INVAL: 22, NOTTY: 25, NOSYS: 38, SPIPE: 29, AGAIN: 11, CHILD: 10, NOTDIR: 20 };

export async function loadCPU(wasmPath, memBytes = 256 << 20, opts = {}) {
  // wasmPath: a file name (Node.js) or the bytes. In the kernel of a node there is the module of its
  // CPUs (smp.mjs): this is the first one, or opts.cpu
  let module = await WebAssembly.compile(typeof wasmPath === "string" ? (await import("node:fs")).readFileSync(wasmPath) : wasmPath);
  const n = opts.cpu ?? 0, [own] = WebAssembly.Module.customSections(module, "cpus");
  if (own) module = await WebAssembly.compile(new Uint8Array(own, 4));
  // each CPU has its statics in 16 MiB of its own, and the memory of the programs begins behind all of them: the
  // first one uses some of the last one's
  const cpus = own ? new Uint32Array(own, 0, 1)[0] : 1, end = CPU_END * cpus;
  memBytes += CPU_END * (cpus - 1);
  // the decoded instructions come behind the memory of the programs, and then the code that CPUs share
  const pages = (memBytes + TABLES * (own ? n + 2 : 1)) >>> 16;
  const memory = new WebAssembly.Memory({ initial: pages, maximum: pages, shared: !!own });
  // the probes at a64_init may fail
  const jit = jitHost(memory, opts.jitError ?? ((e) => { if (cpu.x) console.error("jit:", e.message); }));
  // opts.ahead, or AHEAD=<n>: another instance compiles, as on the thread of ../../host/ahead.ts, and
  // a module is there when the CPU asks for it the nth time. opts.onPage gets both for each page.
  // opts.other: one instance for several CPUs, compiler() of that file.
  const late = own || opts.onModule ? 0 : Number(opts.ahead ?? globalThis.process?.env.AHEAD ?? 0), answers = [];
  const other = late ? opts.other ?? await compiler(module, opts.full) : null, machine = other?.machine(), known = new Set(machine?.news());
  let many;
  const ahead = {
    ahead: (at, len) => {
      const page = cpu.u8.slice(at, at + len);
      // the module of many pages takes longer, and what was asked after it can come first
      if (new Uint32Array(page.buffer, 8, 1)[0] === JOIN) { many = { ...machine.get(page), asks: -late }; many.steps?.forEach((step) => step()); return; }
      answers.push({ ...machine.get(page), asks: 0 });
      for (const hash of machine.news()) known.add(hash);
      opts.onPage?.(cpu, other, page);
    },
    ready: (at) => {
      let answer = many;
      if (many && ++many.asks >= late) many = undefined;
      else if (answers.length && ++answers[0].asks >= late) answer = answers.shift();
      else return 0;
      const { made, module } = answer;
      cpu.u8.set(made, at);
      jit.module = module;
      return 1;
    },
    turn() {},
    known: (hash) => Number(hash ? known.has(hash >>> 0) : known.size > 0),
  };
  const cpu = { memory, end, get modules() { return jit.modules; }, get moduleBytes() { return jit.bytes; } };
  const imports = {
    env: { memory, base: CPU_END * n },
    cpu: {
      now: opts.now || (() => performance.now()),
      nap() {}, ...ahead,
      jit: opts.onModule ? (code, len, slot) => { opts.onModule(cpu.u8.slice(code, code + len)); return jit.jit(code, len, slot); } : jit.jit,
    },
  };
  const instance = await WebAssembly.instantiate(module, imports);
  jit.table = instance.exports.__indirect_function_table;
  instance.exports.a64_tables(memBytes + TABLES * n);
  instance.exports.a64_shared?.(memBytes + TABLES * (n + 1));
  cpu.u8 = new Uint8Array(memory.buffer);
  cpu.u32 = new Uint32Array(memory.buffer);
  cpu.dv = new DataView(memory.buffer);
  cpu.size = memBytes;
  cpu.x = instance.exports;
  // (before a64_init, as in the host of the kernel)
  if (late) cpu.x.a64_ahead(1);
  if (opts.jit === false) cpu.x.a64_jit_config(0, 0);
  if (opts.threshold !== undefined) cpu.x.a64_jit_config(1, opts.threshold);
  // opts.join, or JOIN=<n>: the pages are joined after n thousand instructions, and again after twice as many
  const joined = late && Number(opts.join ?? globalThis.process?.env.JOIN ?? 0);
  if (joined) { cpu.x.a64_jit_config(17, joined); cpu.x.a64_jit_config(18, 0); }
  if (opts.forceJit) cpu.x.a64_jit_config(2, 1);
  if (cpu.x.a64_init() !== 1) throw new Error("a64_init: wrong ABI");
  jit.modules = 0; jit.bytes = 0;
  cpu.info = cpu.x.a64_info();
  Object.defineProperty(cpu, "icount", { get: () => Number(cpu.dv.getBigUint64(cpu.info + 32, true)) });
  cpu.hwcap = Number(cpu.dv.getBigUint64(cpu.info + 24, true));
  cpu.hwcap2 = cpu.dv.getUint32(cpu.info + 20, true);
  return cpu;
}

class Space {
  constructor(k) {
    this.k = k; this.pgd = k.allocPage(); this.asid = k.nextAsid++;
    this.vmas = [];          // { start, end, prot, data, off }: data is file content at off for start
    this.brk = 0; this.brkStart = 0; this.mmapTop = 0x7f00_0000_0000;
  }
  vma(va) { return this.vmas.find((v) => va >= v.start && va < v.end); }
  // address of the last-level entry of va, or 0
  pteAddr(va, create) {
    const { u32 } = this.k.cpu;
    let table = this.pgd;
    for (let shift = 39; ; shift -= 9) {
      const p = table + (Math.floor(va / 2 ** shift) % 512) * 8;
      if (shift === 12) return p;
      let e = u32[p >> 2];
      if (!(e & PTE.P)) {
        if (!create) return 0;
        e = this.k.allocPage() | PTE.P;
        u32[p >> 2] = e; u32[(p >> 2) + 1] = 0;
      }
      table = (e & ~0xfff) >>> 0;
    }
  }
  map(start, len, prot, data = null, off = 0) {
    const end = start + Math.ceil(len / PAGE) * PAGE;
    this.unmap(start, end - start);
    this.vmas.push({ start, end, prot, data, off });
  }
  unmap(start, len) {
    const end = start + Math.ceil(len / PAGE) * PAGE, { u32 } = this.k.cpu, out = [];
    let any = false;
    for (const v of this.vmas) {
      if (v.end <= start || v.start >= end) { out.push(v); continue; }
      any = true;
      if (v.start < start) out.push({ ...v, end: start });
      if (v.end > end) out.push({ ...v, start: end, off: v.off + (end - v.start) });
      for (let va = Math.max(v.start, start); va < Math.min(v.end, end); va += PAGE) {
        const p = this.pteAddr(va, false);
        if (p && (u32[p >> 2] & PTE.P)) { this.k.freePage((u32[p >> 2] & ~0xfff) >>> 0); u32[p >> 2] = 0; u32[(p >> 2) + 1] = 0; }
      }
    }
    this.vmas = out;
    if (any) this.k.cpu.x.a64_flush_range(this.asid, BigInt(start), BigInt(end));
  }
  protect(start, len, prot) {
    const end = start + Math.ceil(len / PAGE) * PAGE, { u32 } = this.k.cpu, out = [];
    for (const v of this.vmas) {
      if (v.end <= start || v.start >= end) { out.push(v); continue; }
      if (v.start < start) out.push({ ...v, end: start });
      if (v.end > end) out.push({ ...v, start: end, off: v.off + (end - v.start) });
      const s = Math.max(v.start, start), e = Math.min(v.end, end);
      out.push({ ...v, start: s, end: e, prot, off: v.off + (s - v.start) });
      for (let va = s; va < e; va += PAGE) {
        const p = this.pteAddr(va, false);
        if (p && (u32[p >> 2] & PTE.P)) u32[p >> 2] = (u32[p >> 2] & ~(PTE.W | PTE.X)) | (prot & PROT.W ? PTE.W : 0) | (prot & PROT.X ? PTE.X : 0);
      }
    }
    this.vmas = out;
    this.k.cpu.x.a64_flush_range(this.asid, BigInt(start), BigInt(end));
  }
  // makes the page of va present for the access; false: a bad access
  fault(va, access) {
    const v = this.vma(va);
    if (!v) return false;
    if (access === 1 && !(v.prot & PROT.W)) return false;
    if (access === 2 && !(v.prot & PROT.X)) return false;
    if (!(v.prot & PROT.R)) return false;
    const page = va - (va % PAGE), p = this.pteAddr(page, true), { u32, u8 } = this.k.cpu;
    if (u32[p >> 2] & PTE.P) return true;  // the entry got more rights
    const phys = this.k.allocPage();
    if (v.data) {
      const from = v.off + (page - v.start);
      if (from < v.data.length) u8.set(v.data.subarray(from, Math.min(from + PAGE, v.data.length)), phys);
    }
    u32[p >> 2] = phys | PTE.P | (v.prot & PROT.W ? PTE.W : 0) | (v.prot & PROT.X ? PTE.X : 0);
    u32[(p >> 2) + 1] = 0;
    this.k.stats.faults++;
    if (v.prot & PROT.X) this.k.cpu.x.a64_code_changed(phys, phys + PAGE);
    return true;
  }
  // physical address of va for the kernel
  phys(va, write) {
    if (!this.fault(va, write ? 1 : 0)) return 0;
    const p = this.pteAddr(va, false);
    return ((this.k.cpu.u32[p >> 2] & ~0xfff) >>> 0) + (va % PAGE);
  }
  free() {
    this.unmap(0, 2 ** 48);
    this.k.cpu.x.a64_flush_asid(this.asid);
  }
}

export class Kernel {
  constructor(cpu, opts = {}) {
    this.cpu = cpu; this.next = cpu.end; this.freePages = []; this.nextAsid = 1; this.nextPid = 100;
    this.stats = { syscalls: 0, faults: 0 }; this.out = ""; this.outBytes = []; this.files = new Map(); this.tasks = [];
    this.trace = opts.trace || false; this.current = null; this.onSignal = null;
  }
  allocPage() {
    let p = this.freePages.pop();
    if (p === undefined) {
      p = this.next; this.next += PAGE;
      if (this.next > this.cpu.size) throw new Error("out of memory");
    }
    this.cpu.u8.fill(0, p, p + PAGE);
    return p;
  }
  freePage(p) { this.freePages.push(p); }

  copyOut(space, va, bytes) {
    for (let done = 0; done < bytes.length;) {
      const n = Math.min(bytes.length - done, PAGE - ((va + done) % PAGE)), p = space.phys(va + done, true);
      if (!p) return false;
      this.cpu.u8.set(bytes.subarray(done, done + n), p); done += n;
    }
    return true;
  }
  copyIn(space, va, len) {
    const out = new Uint8Array(len);
    for (let done = 0; done < len;) {
      const n = Math.min(len - done, PAGE - ((va + done) % PAGE)), p = space.phys(va + done, false);
      if (!p) return null;
      out.set(this.cpu.u8.subarray(p, p + n), done); done += n;
    }
    return out;
  }
  str(space, va) {
    let s = "";
    for (;;) {
      const p = space.phys(va++, false);
      if (!p) return null;
      const c = this.cpu.u8[p];
      if (!c) return s;
      s += String.fromCharCode(c);
    }
  }

  exec(elf, argv, env = ["PATH=/bin", "HOME=/"]) {
    const dv = new DataView(elf.buffer, elf.byteOffset, elf.byteLength), space = new Space(this);
    if (dv.getUint32(0, true) !== 0x464c457f || dv.getUint16(18, true) !== 183) throw new Error("not an aarch64 ELF");
    const type = dv.getUint16(16, true), base = type === 3 ? 0x5555_5555_0000 : 0;
    const entry = Number(dv.getBigUint64(24, true)) + base, phoff = Number(dv.getBigUint64(32, true));
    const phentsize = dv.getUint16(54, true), phnum = dv.getUint16(56, true);
    let end = 0, phdr = 0;
    for (let i = 0; i < phnum; i++) {
      const o = phoff + i * phentsize, ptype = dv.getUint32(o, true), flags = dv.getUint32(o + 4, true);
      const off = Number(dv.getBigUint64(o + 8, true)), vaddr = Number(dv.getBigUint64(o + 16, true)) + base;
      const filesz = Number(dv.getBigUint64(o + 32, true)), memsz = Number(dv.getBigUint64(o + 40, true));
      if (ptype === 6) phdr = vaddr;
      if (ptype !== 1) continue;
      const prot = (flags & 4 ? PROT.R : 0) | (flags & 2 ? PROT.W : 0) | (flags & 1 ? PROT.X : 0);
      const start = vaddr - (vaddr % PAGE), fileEnd = vaddr + filesz, memEnd = vaddr + memsz;
      // the file part: a copy, zero after the end of the file data
      const data = new Uint8Array(Math.ceil((fileEnd - start) / PAGE) * PAGE);
      data.set(elf.subarray(off, off + filesz), vaddr - start);
      space.map(start, data.length, prot, data, 0);
      const fileTop = start + data.length;
      if (memEnd > fileTop) space.map(fileTop, memEnd - fileTop, prot);
      end = Math.max(end, Math.ceil(memEnd / PAGE) * PAGE);
      if (!phdr && off === 0) phdr = vaddr + phoff;
    }
    space.brk = space.brkStart = end;
    const stackTop = 0x7fff_f000_0000, stackSize = 8 << 20;
    space.map(stackTop - stackSize, stackSize, PROT.R | PROT.W);
    // strings, then the vectors
    let sp = stackTop;
    const push = (bytes) => { sp -= bytes.length; this.copyOut(space, sp, bytes); return sp; };
    const cstr = (s) => push(new Uint8Array([...latin1(s), 0]));
    const random = push(new Uint8Array(16).map((_, i) => i * 17 + 1));
    const argp = argv.map(cstr), envp = env.map(cstr);
    const aux = [[3, phdr], [4, phentsize], [5, phnum], [6, PAGE], [7, 0], [9, entry], [11, 0], [12, 0], [13, 0], [14, 0],
      [16, this.cpu.hwcap], [26, this.cpu.hwcap2], [17, 100], [23, 0], [25, random], [0, 0]];
    const words = [argv.length, ...argp, 0, ...envp, 0, ...aux.flat()];
    sp = Math.floor((sp - words.length * 8) / 16) * 16;
    const buf = new Uint8Array(words.length * 8), bdv = new DataView(buf.buffer);
    words.forEach((w, i) => bdv.setBigUint64(i * 8, BigInt(w), true));
    this.copyOut(space, sp, buf);
    const regs = this.allocPage();
    const task = { pid: this.nextPid++, space, regs, exited: null, signals: new Map(), heap: { start: end }, fds: new Map(), clearTid: 0 };
    task.fds.set(0, { kind: "in", data: new Uint8Array(0), pos: 0 });
    task.fds.set(1, { kind: "out" }); task.fds.set(2, { kind: "out" });
    this.setReg(task, 31, sp); this.setPc(task, entry);
    this.tasks.push(task);
    return task;
  }
  reg(task, n) { return this.cpu.dv.getBigUint64(task.regs + n * 8, true); }
  regN(task, n) { return Number(BigInt.asIntN(64, this.reg(task, n))); }
  setReg(task, n, v) { this.cpu.dv.setBigUint64(task.regs + n * 8, BigInt.asUintN(64, BigInt(v)), true); }
  pc(task) { return Number(this.cpu.dv.getBigUint64(task.regs + REGS.pc, true)); }
  setPc(task, v) { this.cpu.dv.setBigUint64(task.regs + REGS.pc, BigInt(v), true); }

  // Runs the task until it exits ("exit") or, with slices, until the budget of slices is used ("budget")
  run(task, budget = 100000, slices = Infinity) {
    const { x, dv, info } = this.cpu;
    if (this.current !== task) { x.a64_set_space(task.space.pgd, task.space.asid); this.current = task; }
    for (;;) {
      const ev = x.a64_run(task.regs, budget, 0);
      switch (ev) {
        case EV.BUDGET: if (--slices <= 0) return "budget"; break;
        case EV.PENDING: return "pending";
        case EV.SYSCALL: {
          this.stats.syscalls++;
          const nr = this.regN(task, 8), a = [0, 1, 2, 3, 4, 5].map((i) => this.regN(task, i));
          const r = this.syscall(task, nr, a);
          if (this.trace) console.error(`syscall ${nr}(${a.map((v) => v.toString(16)).join(", ")}) = ${typeof r === "number" ? r.toString(16) : r}`);
          if (task.exited !== null) { task.space.free(); this.freePage(task.regs); this.current = null; return "exit"; }
          if (r !== undefined) this.setReg(task, 0, r);
          break;
        }
        case EV.FAULT: {
          const addr = Number(dv.getBigUint64(info + 8, true)), access = dv.getUint32(info + 4, true);
          if (addr < 2 ** 48 && task.space.fault(addr, access)) break;
          if (!this.signal(task, 11, addr)) return this.kill(task, `SIGSEGV at ${addr.toString(16)} (access ${access}), pc ${this.pc(task).toString(16)}`);
          break;
        }
        case EV.UNDEF:
          if (!this.signal(task, 4, this.pc(task))) return this.kill(task, `SIGILL: ${dv.getUint32(info + 16, true).toString(16).padStart(8, "0")} at ${this.pc(task).toString(16)}`);
          break;
        case EV.BRK:
          if (!this.signal(task, 5, this.pc(task))) return this.kill(task, `SIGTRAP at ${this.pc(task).toString(16)}`);
          break;
        case EV.ALIGN:
          if (!this.signal(task, 7, Number(dv.getBigUint64(info + 8, true)))) return this.kill(task, `SIGBUS at ${this.pc(task).toString(16)}`);
          break;
        default: throw new Error("event " + ev);
      }
    }
  }
  kill(task, why) { task.exited = -1; task.killed = why; task.space.free(); this.current = null; return "killed"; }
  // A handler that does not return: x0 = signal, x1 = fault address, x2 = pc of the fault
  signal(task, sig, addr) {
    if (this.onSignal && this.onSignal(task, sig, addr)) return true;
    const h = task.signals.get(sig);
    if (!h) return false;
    this.setReg(task, 0, sig); this.setReg(task, 1, addr); this.setReg(task, 2, this.pc(task)); this.setReg(task, 30, 0);
    this.setPc(task, h);
    return true;
  }

  syscall(task, nr, a) {
    const s = task.space;
    const put = (va, bytes) => (this.copyOut(s, va, bytes) ? 0 : -E.FAULT);
    const u64s = (...v) => { const b = new Uint8Array(v.length * 8), d = new DataView(b.buffer); v.forEach((x, i) => d.setBigUint64(i * 8, BigInt.asUintN(64, BigInt(x)), true)); return b; };
    const stat = (va, f) => {
      const b = new Uint8Array(128), d = new DataView(b.buffer), isFile = f.kind === "file", isDir = f.kind === "dir";
      d.setUint32(16, isFile ? 0o100755 : isDir ? 0o40755 : 0o20620, true); d.setUint32(20, 1, true);
      d.setBigUint64(48, BigInt(isFile ? f.data.length : 0), true); d.setUint32(56, 4096, true);
      return put(va, b);
    };
    const write = (fd, bytes) => {
      const f = task.fds.get(fd);
      if (!f) return -E.BADF;
      if (f.kind !== "out") return -E.BADF;
      this.out += fromLatin1(bytes); this.outBytes.push(bytes.slice());
      return bytes.length;
    };
    const read = (fd, va, len) => {
      const f = task.fds.get(fd);
      if (!f || f.kind === "out" || f.kind === "dir") return -E.BADF;
      const n = Math.min(len, f.data.length - f.pos);
      if (n > 0 && !this.copyOut(s, va, f.data.subarray(f.pos, f.pos + n))) return -E.FAULT;
      f.pos += Math.max(n, 0);
      return Math.max(n, 0);
    };
    switch (nr) {
      case 17: return put(a[0], new Uint8Array([47, 0])) || 2;                      // getcwd
      case 23: case 24: {                                                            // dup, dup3
        const f = task.fds.get(a[0]);
        if (!f) return -E.BADF;
        let fd = nr === 24 ? a[1] : 0;
        if (nr === 23) while (task.fds.has(fd)) fd++;
        task.fds.set(fd, f);
        return fd;
      }
      case 25: return task.fds.has(a[0]) ? 0 : -E.BADF;                              // fcntl
      case 29: return task.fds.has(a[0]) ? -E.NOTTY : -E.BADF;                       // ioctl
      case 48: {                                                                     // faccessat
        const p = this.str(s, a[1]);
        return this.files.has(p) || p === "/" ? 0 : -E.NOENT;
      }
      case 49: return 0;                                                             // chdir
      case 56: {                                                                     // openat
        const p = this.str(s, a[1]);
        if (p === null) return -E.FAULT;
        let fd = 3;
        while (task.fds.has(fd)) fd++;
        if (p === "/" || p === ".") { task.fds.set(fd, { kind: "dir" }); return fd; }
        if (p === "/dev/null") { task.fds.set(fd, { kind: "in", data: new Uint8Array(0), pos: 0, sink: true }); return fd; }
        const data = this.files.get(p);
        if (!data) return -E.NOENT;
        task.fds.set(fd, { kind: "file", data, pos: 0 });
        return fd;
      }
      case 57: return task.fds.delete(a[0]) ? 0 : -E.BADF;                           // close
      case 61: return 0;                                                             // getdents64
      case 62: {                                                                     // lseek
        const f = task.fds.get(a[0]);
        if (!f) return -E.BADF;
        if (f.kind !== "file") return -E.SPIPE;
        f.pos = a[2] === 0 ? a[1] : a[2] === 1 ? f.pos + a[1] : f.data.length + a[1];
        return f.pos;
      }
      case 63: return read(a[0], a[1], a[2]);                                        // read
      case 64: {                                                                     // write
        const b = this.copyIn(s, a[1], a[2]);
        return b ? write(a[0], b) : -E.FAULT;
      }
      case 65: case 66: {                                                            // readv, writev
        let total = 0;
        for (let i = 0; i < a[2]; i++) {
          const iov = this.copyIn(s, a[1] + i * 16, 16);
          if (!iov) return -E.FAULT;
          const d = new DataView(iov.buffer), base = Number(d.getBigUint64(0, true)), len = Number(d.getBigUint64(8, true));
          if (!len) continue;
          let r;
          if (nr === 65) r = read(a[0], base, len);
          else { const b = this.copyIn(s, base, len); r = b ? write(a[0], b) : -E.FAULT; }
          if (r < 0) return total || r;
          total += r;
          if (r < len) break;
        }
        return total;
      }
      case 67: {                                                                     // pread64
        const f = task.fds.get(a[0]);
        if (!f || f.kind !== "file") return -E.BADF;
        const n = Math.max(0, Math.min(a[2], f.data.length - a[3]));
        return n && !this.copyOut(s, a[1], f.data.subarray(a[3], a[3] + n)) ? -E.FAULT : n;
      }
      case 78: return -E.INVAL;                                                      // readlinkat
      case 79: {                                                                     // newfstatat
        const p = this.str(s, a[1]);
        if (p === "" ) { const f = task.fds.get(a[0]); return f ? stat(a[2], f) : -E.BADF; }
        if (p === "/" || p === ".") return stat(a[2], { kind: "dir" });
        const data = this.files.get(p);
        return data ? stat(a[2], { kind: "file", data }) : -E.NOENT;
      }
      case 80: { const f = task.fds.get(a[0]); return f ? stat(a[1], f) : -E.BADF; } // fstat
      case 93: case 94: task.exited = a[0] & 255; return 0;                          // exit, exit_group
      case 96: task.clearTid = a[0]; return task.pid;                                // set_tid_address
      case 98: return 0;                                                             // futex
      case 99: return 0;                                                             // set_robust_list
      case 101: case 115: return 0;                                                  // nanosleep
      case 113: {                                                                    // clock_gettime
        const t = a[0] === 0 ? Date.now() : performance.now();
        return put(a[1], u64s(Math.floor(t / 1000), Math.floor((t % 1000) * 1e6)));
      }
      case 129: case 131: task.exited = 128 + (nr === 129 ? a[1] : a[2]); return 0;   // kill, tgkill: of itself
      case 132: return 0;                                                            // sigaltstack
      case 134: {                                                                    // rt_sigaction
        if (a[1]) {
          const b = this.copyIn(s, a[1], 8);
          if (!b) return -E.FAULT;
          const h = Number(new DataView(b.buffer).getBigUint64(0, true));
          if (h > 1) task.signals.set(a[0], h); else task.signals.delete(a[0]);
        }
        return 0;
      }
      case 135: return 0;                                                            // rt_sigprocmask
      case 160: {                                                                    // uname
        const b = new Uint8Array(65 * 6);
        ["Linux", "tab", "7.4.0", "#1", "aarch64", ""].forEach((v, i) => b.set(latin1(v), i * 65));
        return put(a[0], b);
      }
      case 172: case 178: return task.pid;                                           // getpid, gettid
      case 173: return 1;                                                            // getppid
      case 174: case 175: case 176: case 177: return 0;                              // getuid ...
      case 179: return put(a[0], new Uint8Array(112));                               // sysinfo
      case 214: {                                                                    // brk
        if (a[0] >= s.brkStart && a[0] < s.brkStart + (1 << 30)) {
          const old = Math.ceil(s.brk / PAGE) * PAGE, neu = Math.ceil(a[0] / PAGE) * PAGE;
          if (neu > old) s.map(old, neu - old, PROT.R | PROT.W);
          else if (neu < old) s.unmap(neu, old - neu);
          s.brk = a[0];
        }
        return s.brk;
      }
      case 215: s.unmap(a[0], a[1]); return 0;                                       // munmap
      case 216: return -E.NOMEM;                                                     // mremap
      case 222: {                                                                    // mmap
        const len = Math.ceil(a[1] / PAGE) * PAGE, fixed = a[3] & 0x10;
        let addr = a[0];
        if (!fixed) { s.mmapTop -= len + PAGE; addr = s.mmapTop; }
        let data = null;
        if (!(a[3] & 0x20)) {
          const f = task.fds.get(a[4]);
          if (!f || f.kind !== "file") return -E.BADF;
          data = f.data.slice(a[5], a[5] + len);
        }
        s.map(addr, len, a[2] & 7, data, 0);
        return addr;
      }
      case 226: s.protect(a[0], a[1], a[2] & 7); return 0;                           // mprotect
      case 233: return 0;                                                            // madvise
      case 261: return a[3] ? put(a[3], u64s(8 << 20, 8 << 20)) : 0;                  // prlimit64
      case 278: {                                                                    // getrandom
        const b = new Uint8Array(a[1]).map((_, i) => (i * 37 + 11) & 255);
        return put(a[0], b) || a[1];
      }
      case 220: case 221: case 260: case 59: return -E.NOSYS;                        // clone, execve, wait4, pipe2
      default:
        if (this.trace) console.error("unknown system call", nr);
        return -E.NOSYS;
    }
  }
}

// Runs one program to its end: { status, out, instructions, ms }
export function runProgram(k, elf, argv, opts = {}) {
  const task = k.exec(elf, argv, opts.env);
  if (opts.stdin) task.fds.get(0).data = opts.stdin;
  k.out = ""; k.outBytes = [];
  const i0 = k.cpu.icount, t0 = performance.now();
  const r = k.run(task, opts.budget || 100000);
  return { r, task, status: task.exited, killed: task.killed, out: k.out, ms: performance.now() - t0, instructions: k.cpu.icount - i0 };
}
