// SPDX-License-Identifier: MIT
// Samples what the CPU of a pod does while it runs, for charts over time (browser/trace.cjs):
// the instructions that ran and the modules of the JIT, and with a CPU built with
// `--features prof,dbg` (cpu/src/prof.rs) also which pages of code ran, in the interpreter or
// in a module, and in the end every instruction of a module with its count.
//
//   const heat = install();   before the kernel boots: it hooks WebAssembly.instantiate
//   heat.finish()             {ticks, pages, samples, insns}
//
// A page is named by a hash of its bytes (pageHash), so that the reader can look for it in the
// files of the image. Works in Node.js and in a worker of a page.
const SLOTS = 4096, KINDS = 512, STATES = 5, META = 0x00b80000, LIST_AT = 16384;
/** the least ms between two samples and the share of the time that sampling may take: [the build that ships, the prof build] */
const EVERY = [20, 5], SHARE = [0.03, 0.1];

/** two hashes of the 4096 bytes at `at` of a Uint32Array: 16 hex digits */
export function pageHash(u32, at = 0) {
  let a = 0x811c9dc5, b = 0x9e3779b9;
  for (let i = at; i < at + 1024; i++) {
    const w = u32[i];
    a = Math.imul(a ^ w, 0x01000193);
    b = Math.imul(b + w, 0x85ebca6b) ^ (b >>> 13);
  }
  return (a >>> 0).toString(16).padStart(8, "0") + (b >>> 0).toString(16).padStart(8, "0");
}

export function install() {
  let cpu, memory, u32, info, P = 0, calls = 0, next = 0, t0 = 0;
  const mods = [];
  const ticks = [], samples = [], pages = [], byAddr = new Map();
  const key = new Uint32Array(SLOTS), seen = new Uint32Array(SLOTS);
  const now = () => performance.timeOrigin + performance.now();

  const page = (addr) => {
    let i = byAddr.get(addr);
    if (i === undefined) {
      i = pages.length;
      byAddr.set(addr, i);
      pages.push({ addr, hash: pageHash(u32, addr >>> 2), interp: 0, module: 0 });
    }
    return i;
  };
  // a module of the JIT of the prof build: its memory "p" has a counter per instruction and
  // the list of its instructions. An instruction that was compiled with the one before it
  // has no counter of its own.
  const module = (p) => {
    const d = new DataView(p.buffer), n = d.getUint32(LIST_AT, true), at = [], weight = [], list = [];
    for (let e = 0; e < n; e++) {
      const o = LIST_AT + 8 + e * 12, i = d.getUint16(o, true), paired = d.getUint8(o + 5) & 2;
      if (paired && at.length) weight[weight.length - 1]++;
      else { at.push(i); weight.push(1); }
      list.push(i);
    }
    mods.push({ page: d.getUint32(LIST_AT + 4, true), at, weight, list, counters: new Uint32Array(p.buffer, 0, 2048), last: 0 });
  };
  const ran = (m) => {
    let sum = 0;
    for (let k = 0; k < m.at.length; k++) sum += (m.counters[m.at[k] * 2] + m.counters[m.at[k] * 2 + 1] * 4294967296) * m.weight[k];
    return sum;
  };

  const sample = (t) => {
    if (u32.buffer !== memory.buffer) u32 = new Uint32Array(memory.buffer);
    const st = (k) => cpu.a64_jit_stat?.(k) >>> 0;
    // time, instructions, modules, bytes of modules, pages with new code
    ticks.push([Math.round((t - t0) * 10) / 10, u32[(info + 32) >>> 2] + u32[(info + 36) >>> 2] * 4294967296, st(0), st(1), st(8)]);
    if (!P) return;
    const row = new Map();
    const add = (addr, how, n) => {
      const i = page(addr), r = row.get(i) ?? [0, 0];
      r[how] += n; row.set(i, r);
      pages[i][how ? "module" : "interp"] += n;
    };
    const slot = (P + STATES * KINDS * 8) >>> 2;
    for (let s = 0; s < SLOTS; s++) {
      const k = u32[(META >>> 2) + s * 4], n = u32[slot + s];
      // the slot has another page now: its counter began again
      if (k !== key[s]) { key[s] = k; seen[s] = 0; }
      if (n < seen[s]) seen[s] = 0;
      if (k && n > seen[s]) add(k - 1, 0, n - seen[s]);
      seen[s] = n;
    }
    for (const m of mods) {
      const n = ran(m);
      if (n > m.last) add(m.page, 1, n - m.last);
      m.last = n;
    }
    samples.push([ticks.length - 1, ...[...row].flatMap(([i, [a, b]]) => [i, a, b])]);
  };
  const tick = () => {
    const t = now();
    if (t < next) return;
    sample(t);
    const took = now() - t;
    next = t + Math.max(EVERY[P ? 1 : 0], took / SHARE[P ? 1 : 0]);
  };

  const Instance = WebAssembly.Instance;
  WebAssembly.Instance = function (m, imports) {
    const i = new Instance(m, imports);
    if (i.exports.p) module(i.exports.p);
    return i;
  };
  WebAssembly.Instance.prototype = Instance.prototype;
  const instantiate = WebAssembly.instantiate;
  WebAssembly.instantiate = async function (m, imports) {
    const r = await instantiate.call(WebAssembly, m, imports);
    const e = r.exports ?? r.instance?.exports;
    if (!e?.a64_run) return r;
    cpu = e; memory = imports.env.memory; u32 = new Uint32Array(memory.buffer);
    info = e.a64_info(); P = e.a64_prof?.() ?? 0; t0 = now();
    const run = e.a64_run;
    const exports = { ...e, a64_run: (regs, budget, flags) => { const x = run(regs, budget, flags); if ((++calls & 15) === 0) tick(); return x; } };
    return r.exports ? { exports } : { module: r.module, instance: { exports } };
  };

  return {
    finish() {
      if (!cpu) return null;
      sample(now());
      // dispatches of the interpreter are not instructions: some run two
      let instructions = 0, dispatches = 0;
      if (P) {
        const d = new DataView(memory.buffer), names = [];
        for (let k = 0; k < KINDS; k++) {
          const n = cpu.a64_prof_name(k), ab = cpu.a64_prof_kind(k) >>> 0;
          names[k] = [n ? new TextDecoder().decode(new Uint8Array(memory.buffer, P + STATES * KINDS * 8 + SLOTS * 4 + 1024, n).slice()) : "", ab & 0xffff, ab >>> 16];
        }
        for (let st = 0; st < 4; st++) for (let k = 2; k < KINDS; k++) {
          const v = Number(d.getBigUint64(P + (st * KINDS + k) * 8, true)), [, a, b] = names[k];
          if (!v || names[a][0] === "" || /^(Stop|Leave|LeaveTo|Next)$/.test(names[a][0])) continue;
          dispatches += v; instructions += b !== 0xffff ? 2 * v : v;
        }
      }
      // per module: the page, then index and count of every instruction that ran
      const insns = [];
      for (const m of mods) {
        const row = [byAddr.get(m.page) ?? page(m.page)];
        let head = 0;
        for (const i of m.list) {
          const own = m.at.includes(i);
          if (own) head = m.counters[i * 2] + m.counters[i * 2 + 1] * 4294967296;
          if (head) row.push(i, head);
        }
        if (row.length > 1) insns.push(row);
      }
      return { t0, ticks, pages, samples, insns, perDispatch: dispatches ? instructions / dispatches : 1 };
    },
  };
}
