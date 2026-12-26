// SPDX-License-Identifier: MIT
// The report of a CPU built with `--features prof,dbg` (src/prof.rs): which instructions ran,
// by kind, and how: in a module (as Wasm code, through a function of the interpreter), in the
// loop of the interpreter (in a page without a module, in one that is half way, in one that has
// a module), or in a handler (left by a module, or the loop does not know them). And the blocks
// that ran most.
//
//   node --import ./cpu/test/prof.mjs test/app.mjs <image> ...        (WASMKERNEL_DIST: the prof build)
//   PROF_TOP=30 lines per list, PROF_BLOCKS=20 blocks, PROF_JSON=file for all of it
//
// It hooks WebAssembly.Instance to see the modules of the JIT and prints when the process ends.
const mods = [];
let cpu, memory;
const Instance = WebAssembly.Instance;
WebAssembly.Instance = function (m, imports) {
  const i = new Instance(m, imports);
  if (i.exports.p) mods.push(i.exports.p);
  return i;
};
WebAssembly.Instance.prototype = Instance.prototype;
const instantiate = WebAssembly.instantiate;
WebAssembly.instantiate = async function (m, imports) {
  const r = await instantiate.call(WebAssembly, m, imports);
  const e = (r.exports ?? r.instance?.exports);
  if (e?.a64_prof) { cpu = e; memory = imports.env.memory; }
  return r;
};

// the class of an `Op` (src/interp.rs) or of a kind of the loop (src/hot.rs)
const cls = (n) => {
  if (/^A[xw]$/.test(n)) return "add/move/constant";
  if (/^(Lp|Sp|Zva|Lds)/.test(n)) return "load/store";
  if (/^(BNear|BFar|BcFar|Bc|Be|Bn|Cz|C?Bn?z\d+Far|Tbn?zFar)$/i.test(n)) return "branch (direct)";
  if (/^Atom$/.test(n)) return "atomic";
  if (/^Mov[ik]/.test(n)) return "move/address";
  if (/^C(64|32|mp)/.test(n)) return "arithmetic/logic";
  if (/^(St|Ld|Ls)\d|^Stp|^Ldp|^LdLit/.test(n)) return "load/store";
  if (/^(B|Bl|Cbz|Cbnz|Tbz|Tbnz|Bcond)(32|64)?$/.test(n)) return "branch (direct)";
  if (/^(Br|Blr|Ret)$/.test(n)) return "branch (indirect)";
  if (/^V|^Simd$|^Fc|^Fj/.test(n)) return "FP/SIMD";
  if (/^(Ldxr|Stxr|Ldxp|Stxp|Ldar|Stlr|Cas|Casp|Atomic)$/.test(n)) return "atomic";
  if (/^(Svc|Brk|Mrs|Msr|SysOp|Clrex|Udf)$/.test(n)) return "system";
  if (/^(Mov[nzk]|Adr)/.test(n)) return "move/address";
  if (/^(Madd|Msub|Smaddl|Smsubl|Umaddl|Umsubl|Smulh|Umulh|Udiv|Sdiv)/.test(n)) return "mul/div";
  if (/^(Cc|Cs)/.test(n)) return "cond. select/compare";
  return "arithmetic/logic";
};

function report() {
  if (!cpu) return console.log("prof: no CPU with the feature prof");
  const top = Number(process.env.PROF_TOP ?? 14), nblocks = Number(process.env.PROF_BLOCKS ?? 12);
  const buf = memory.buffer, dv = new DataView(buf), P = cpu.a64_prof();
  const KINDS = 512, STATES = 5, SLOTS = 4080, NAME = P + STATES * KINDS * 8 + SLOTS * 4 + 1024;
  // the names of `Op`, and of the instructions that a kind of the loop runs
  const names = [], parts = [];
  const text = (n) => new TextDecoder().decode(new Uint8Array(buf, NAME, n).slice());
  for (let k = 0; k < KINDS; k++) {
    names[k] = text(cpu.a64_prof_name(k));
    parts[k] = text(cpu.a64_prof_kind(k)).split(" ").filter(Boolean);
  }
  const add = (m, k, v) => m.set(k, (m.get(k) ?? 0) + v);
  // --- the interpreter ---
  const stateName = ["interpreter: page without a module, first half", "interpreter: page half way to its module", "interpreter: page has a module", "interpreter: by a handler", "interpreter: by a handler, an entry of a module that the module left"];
  const interp = Array.from({ length: STATES }, () => new Map());
  let decodes = 0, entries = 0, dispatches = 0, looped = 0;
  for (let st = 0; st < STATES; st++) for (let k = 0; k < KINDS; k++) {
    const v = Number(dv.getBigUint64(P + (st * KINDS + k) * 8, true));
    if (!v) continue;
    if (st > 2) { add(interp[st], names[k], v); continue; }
    if (k === 0) decodes += v;
    if (k === 2) entries += v;
    if (!parts[k].length) continue;
    dispatches += v;
    looped += v * parts[k].length;
    for (const n of parts[k]) add(interp[st], n, v);
  }
  // --- the modules ---
  const inline = new Map(), helper = new Map(), call = new Map(), bail = new Map();
  const blocks = [];
  let stInstr = 0, stBytes = 0, deadInstr = 0, deadBytes = 0, rareInstr = 0, rareBytes = 0;
  const insns = [];
  for (const mem of mods) {
    const d = new DataView(mem.buffer), n = d.getUint32(16384, true), page = d.getUint32(16388, true);
    let blk = null, head = 0;
    for (let e = 0; e < n; e++) {
      const o = 16392 + e * 12;
      const i = d.getUint16(o, true), kind = d.getUint16(o + 2, true), mode = d.getUint8(o + 4), fl = d.getUint8(o + 5), bytes = d.getUint16(o + 6, true), word = d.getUint32(o + 8, true);
      let c = Number(d.getBigUint64(i * 8, true));
      if (fl & 2) c = head; else head = c;
      const b = Number(d.getBigUint64(8192 + i * 8, true));
      const name = names[kind];
      add(mode & 1 ? helper : mode & 2 ? call : inline, name, c);
      if (b) add(bail, name, b);
      stInstr++; stBytes += bytes;
      if (c === 0) { deadInstr++; deadBytes += bytes; }
      if (c < 1000) { rareInstr++; rareBytes += bytes; }
      insns.push([c, bytes]);
      if (fl & 1 || !blk) { blk = { page, at: i, n: 0, run: 0, entered: c, ops: [], loop: !!(fl & 4), bails: 0, words: [] }; blocks.push(blk); }
      blk.n++; blk.run += c; blk.bails += b; blk.ops.push(name + (mode & 1 ? "*" : "")); blk.words.push(word);
    }
  }
  const sum = (m) => [...m.values()].reduce((a, b) => a + b, 0);
  const M = (v) => (v / 1e6).toFixed(v < 1e7 ? 2 : 0).padStart(7) + "M";
  const inl = sum(inline), hlp = sum(helper), cal = sum(call), bl = sum(bail);
  const it = interp.map(sum);
  const total = inl + hlp + cal + sum(new Map(it.entries()));
  const info = cpu.a64_info(), icount = Number(dv.getBigUint64(info + 32, true));
  const pct = (v, of = total) => (v / of * 100).toFixed(1).padStart(5) + " %";
  console.log(`\nprof: ${M(total)} instructions counted (the CPU says ${M(icount)}), ${mods.length} modules`);
  const rows = [
    ["module: Wasm code", inl], ["module: Wasm code with a call of the CPU (flags)", cal], ["module: function of the interpreter (helper)", hlp],
    ...[4, 3, 2, 1, 0].map((st) => [stateName[st], it[st]]),
  ];
  for (const [n, v] of rows) console.log(`prof: ${M(v)} ${pct(v)}  ${n}`);
  console.log(`prof: ${M(bl)} bails of modules; ${M(decodes)} times the loop of the interpreter came to an instruction that never ran and ${M(entries)} times to a module; ${M(dispatches)} dispatches of ${(looped / Math.max(dispatches, 1)).toFixed(2)} instructions`);
  {
    const w = [], o = NAME + 64;
    for (let i = 0; i < 8; i++) w.push(Number(dv.getBigUint64(o + i * 8, true)));
    const n = ["a bail", "the budget", "page not in the TLB of code", "page without a module", "page with a module, the instruction ran but is no entry", "page with a module, the instruction never ran", "FPCR"];
    console.log(`prof: -- the modules came back and the next one went on ${M(w[7]).trim()} times, and the interpreter after: ` + n.map((k, i) => `${k} ${M(w[i]).trim()}`).join(", "));
    const c = [];
    for (let i = 0; i < 64; i++) c.push(Number(dv.getBigUint64(o + 64 + i * 8, true)));
    const all = sum(c), upto = (n) => sum(c.slice(0, n + 1));
    const st = (k) => cpu.a64_jit_stat(k) >>> 0;
    if (st(10)) console.log(`prof: -- small functions in the place of their call: ${M(st(27)).trim()} calls ran that way, ${M(st(28)).trim()} went to another function and were calls (counted with the feature dbg)`);
    if (all) console.log(`prof: -- ${M(all).trim()} calls between modules came back to their caller; by the instructions that ran until then: ` + [4, 8, 12, 16, 24, 32, 48, 62].map((n) => `<=${n}: ${pct(upto(n), all).trim()}`).join(", "));
  }
  const list = (title, m, of) => {
    const t = sum(m);
    if (!t) return;
    const byClass = new Map();
    for (const [k, v] of m) add(byClass, cls(k), v);
    console.log(`prof: -- ${title}: ${M(t).trim()} (${pct(t, of ?? total).trim()})`);
    console.log("prof:    classes: " + [...byClass].sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${pct(v, t).trim()}`).join(", "));
    console.log("prof:    kinds: " + [...m].sort((a, b) => b[1] - a[1]).slice(0, top).map(([k, v]) => `${k} ${pct(v, t).trim()}`).join(", "));
  };
  list("in modules as Wasm code", inline);
  list("in modules with a call of the CPU", call);
  list("in modules through the function of the interpreter", helper);
  list("bails by the instruction that bailed", bail);
  for (const st of [4, 3, 2, 1, 0]) list(stateName[st], interp[st]);
  // --- pages by what the interpreter ran in them ---
  const META = 0x00b80000;
  const hist = [new Map(), new Map()];
  const bucket = (n) => Math.min(Math.max(32 - Math.clz32(n), 7), 23);
  for (let s = 0; s < SLOTS; s++) {
    const n = dv.getUint32(P + STATES * KINDS * 8 + s * 4, true);
    if (!n) continue;
    const jit = dv.getUint32(META + s * 16 + 12, true) & 4 ? 1 : 0, b = bucket(n);
    const h = hist[jit].get(b) ?? [0, 0];
    h[0]++; h[1] += n; hist[jit].set(b, h);
  }
  for (let j = 0; j < 2; j++) for (let b = 0; b < 32; b++) {
    const o = P + STATES * KINDS * 8 + SLOTS * 4 + (j * 32 + b) * 16;
    const pg = Number(dv.getBigUint64(o, true)), n = Number(dv.getBigUint64(o + 8, true));
    if (!pg) continue;
    const bb = Math.min(Math.max(b, 7), 23), h = hist[j].get(bb) ?? [0, 0];
    h[0] += pg; h[1] += n; hist[j].set(bb, h);
  }
  for (let j = 0; j < 2; j++) {
    const l = [...hist[j]].sort((a, b) => a[0] - b[0]);
    const tp = l.reduce((a, [, h]) => a + h[0], 0), td = l.reduce((a, [, h]) => a + h[1], 0);
    console.log(`prof: -- pages ${j ? "with" : "without"} a module at the end: ${tp} pages, ${M(td).trim()} instructions in the interpreter; by these instructions of a page (pages, share of all of them):`);
    console.log("prof:    " + l.map(([b, h]) => `<${b >= 20 ? (1 << (b - 20)) + "M" : b >= 10 ? (1 << (b - 10)) + "k" : 1 << b}: ${h[0]} ${pct(h[1], looped + it[3] + it[4]).trim()}`).join(", "));
  }
  // --- how much of the compiled code runs ---
  insns.sort((a, b) => b[0] - a[0]);
  const need = (share) => { let acc = 0, bytes = 0, n = 0; for (const [c, b] of insns) { if (acc >= share * (inl + hlp + cal)) break; acc += c; bytes += b; n++; } return `${pct(n, stInstr).trim()} of the instructions (${pct(bytes, stBytes).trim()} of the bytes)`; };
  console.log(`prof: -- compiled: ${stInstr} instructions, ${(stBytes / 1024).toFixed(0)} KiB of Wasm for them; never ran ${pct(deadInstr, stInstr).trim()} (${pct(deadBytes, stBytes).trim()} of the bytes), ran less than 1000 times ${pct(rareInstr, stInstr).trim()} (${pct(rareBytes, stBytes).trim()})`);
  console.log(`prof:    50 % of the instructions that ran in modules are ${need(0.5)}, 90 %: ${need(0.9)}, 99 %: ${need(0.99)}`);
  // --- blocks ---
  blocks.sort((a, b) => b.run - a.run);
  const byLen = new Map();
  let entered = 0;
  for (const b of blocks) { entered += b.entered; add(byLen, b.entered ? Math.min(Math.ceil(b.run / b.entered / 4) * 4, 48) : 0, b.run); }
  console.log(`prof: -- ${blocks.length} blocks, entered ${M(entered).trim()} times, ${(total && entered ? (inl + hlp + cal) / entered : 0).toFixed(1)} instructions per entry; instructions by the length of a visit: ` + [...byLen].filter(([k]) => k).sort((a, b) => a[0] - b[0]).map(([k, v]) => `<=${k}: ${pct(v, inl + hlp + cal).trim()}`).join(", "));
  const last = (b) => b.ops[b.ops.length - 1];
  const ends = new Map();
  for (const b of blocks) add(ends, cls(last(b).replace("*", "")).startsWith("branch") ? last(b) : "(falls into the next block or leaves)", b.entered);
  console.log("prof:    blocks by their last instruction (entries): " + [...ends].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([k, v]) => `${k} ${pct(v, entered).trim()}`).join(", "));
  console.log(`prof: -- the ${nblocks} blocks that ran most (share of the instructions in modules, entries, instructions per entry, bails, page+index, kinds; * = helper)`);
  for (const b of blocks.slice(0, nblocks)) console.log(`prof:    ${pct(b.run, inl + hlp + cal)} ${M(b.entered)} x ${(b.run / Math.max(b.entered, 1)).toFixed(1).padStart(4)}/${String(b.n).padEnd(2)} ${b.bails ? "bails " + b.bails : ""}${b.loop ? " loop" : ""} ${(b.page >>> 12).toString(16)}+${b.at}: ${b.ops.slice(0, 24).join(" ")}${b.ops.length > 24 ? " ..." : ""}`);
  if (process.env.PROF_JSON) {
    const obj = (m) => Object.fromEntries([...m].sort((a, b) => b[1] - a[1]));
    const fs = process.getBuiltinModule("node:fs");
    fs.writeFileSync(process.env.PROF_JSON, JSON.stringify({ total, icount, inline: obj(inline), call: obj(call), helper: obj(helper), bail: obj(bail), interp: interp.map(obj), blocks: blocks.slice(0, 2000) }));
  }
}
process.on("exit", () => { try { report(); } catch (e) { console.log("prof: " + e.stack); } });
