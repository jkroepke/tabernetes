#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Makes the data of the charts from the records of trace.cjs:
//
//   charts.mjs <record> <record with the prof build, or -> <directory of the image> > charts.json
//
// - threads: the CPU of the browser over time, by what the thread does (the compile threads of
//   V8 are split by the trace events of TurboFan)
// - pod: what the thread of the pod does over time, from its CPU profile; time that the profile
//   gives to no function goes to the trace event of V8 that covers it (a function compiled at
//   its first call, a module of the JIT) or to a read of a layer
// - flame: the call tree of the thread of the pod
// - heat: the pages of code that ran, over time, in the interpreter and in modules, with the
//   file of the image that the page is from (found by its bytes) and the function (ELF symbols)
// Times are ms since "go", the moment the pod starts.
import fs from "node:fs";
import path from "node:path";
import { pageHash } from "../heat.mjs";

const [dir, profDir, imageDir] = process.argv.slice(2);
const read = (d, f) => JSON.parse(fs.readFileSync(path.join(d, f), "utf8"));
const run = read(dir, "run.json"), th = read(dir, "threads.json"), trace = read(dir, "trace.json"), profile = read(dir, "pod.cpuprofile");
const round = run.result.rounds[0], at = run.at, go = at.go;
const w0 = at.boot - go - 10, w1 = at.done - go + 10;
const nice = (x) => { const p = 10 ** Math.floor(Math.log10(x)); return [1, 2, 5, 10].map((m) => m * p).find((v) => v >= x); };
const r1 = (x) => Math.round(x * 10) / 10, r2 = (x) => Math.round(x * 100) / 100;

// --- the thread of the pod: where V8 compiled a module of the JIT inside the window ---
const inWindow = (e) => e.ts / 1000 - go >= w0 && e.ts / 1000 - go <= w1;
const count = new Map();
for (const e of trace) if (e.ph === "X" && inWindow(e) && (e.name === "wasm.SyncCompile" || e.name === "wasm.CompileLazy")) count.set(e.tid, (count.get(e.tid) ?? 0) + 1);
// the worker of the pod names itself (worker.mjs), the last one is the pod after "warm". An old record has no mark
let podTid = trace.filter((e) => e.name === "wasmkernel-pod").sort((a, b) => a.ts - b.ts).at(-1)?.tid;
podTid ??= [...count].sort((a, b) => b[1] - a[1])[0]?.[0];
if (podTid === undefined) podTid = th.threads.filter((t) => t.name.startsWith("DedicatedWorker")).at(-1).tid;
const podPid = th.threads.find((t) => t.tid === podTid)?.pid;

// what covers a moment of the thread of the pod: [from, to, category], times in ms since go
const LAZY = "compile-lazy", MODULE = "compile-module", READ = "read";
const covers = [];
for (const e of trace) {
  if (e.ph !== "X" || e.tid !== podTid || !inWindow(e)) continue;
  const a = e.ts / 1000 - go, b = a + e.dur / 1000;
  if (e.name === "wasm.CompileLazy") covers.push([a, b, e.args?.func_index === 0 ? MODULE : LAZY]);
  else if (e.name === "wasm.SyncCompile" || e.name === "wasm.SyncInstantiate") covers.push([a, b, MODULE]);
}
const reads = round.heat?.reads ?? [];
for (let i = 0; i < reads.length; i += 2) covers.push([reads[i] - run.epoch - go, reads[i] - run.epoch - go + reads[i + 1], READ]);
covers.sort((a, b) => a[0] - b[0]);
let coverAt = 0;
const covered = (t) => {
  while (coverAt < covers.length && covers[coverAt][1] < t) coverAt++;
  for (let i = coverAt; i < covers.length && covers[i][0] <= t; i++) if (covers[i][1] >= t) return covers[i][2];
  return null;
};

// --- the CPU profile of the thread of the pod ---
const demangle = (n) => {
  // Rust v0: _RNvNtCs<hash>_7a64_cpu6interp3hot -> interp::hot
  if (!n.startsWith("_R")) return n;
  const s = n.replace(/Cs[0-9A-Za-z]+_/, "C"), parts = [];
  for (let i = 0; i < s.length;) {
    const m = /^\d+/.exec(s.slice(i));
    if (!m) { i++; continue; }
    i += m[0].length;
    if (s[i] === "_") i++;
    parts.push(s.slice(i, i + Number(m[0])));
    i += Number(m[0]);
  }
  return parts.filter((p) => /^[A-Za-z][A-Za-z0-9_]*$/.test(p) && p !== "a64_cpu").join("::") || n;
};
const CATS = ["module", "interp", "cpu", "kernel", MODULE, LAZY, "host", "native", "idle"];
const parent = new Map();
for (const n of profile.nodes) for (const c of n.children ?? []) parent.set(c, n.id);
const describe = (n) => {
  const f = n.callFrame, u = f.url;
  if (f.functionName === "(idle)") return ["idle", "(idle)"];
  if (f.functionName === "(garbage collector)") return ["host", "(garbage collector)"];
  if (f.functionName === "(program)") return ["native", "(native code)"];
  if (f.functionName === "(root)") return ["root", "(root)"];
  if (u.endsWith(".wasm") && u.includes("a64-cpu")) { const name = demangle(f.functionName); return [/^interp/.test(name) || /interp/.test(f.functionName) ? "interp" : "cpu", name]; }
  if (u.endsWith("vmlinux.wasm")) return ["kernel", f.functionName];
  if (u.startsWith("wasm://")) return ["module", "JIT modules"];
  return ["host", `${f.functionName || "(anonymous)"} ${u.split("/").pop()}`.trim()];
};
const info = new Map();
for (const n of profile.nodes) info.set(n.id, describe(n));

const podBucket = Math.max(2, nice((w1 - w0) / 160)), podN = Math.ceil((w1 - w0) / podBucket);
const pod = CATS.map(() => new Float32Array(podN));
const totals = Object.fromEntries(CATS.map((c) => [c, 0]));
// the tree: name and category -> node; time that the profile gives to no function hangs below the root
const tree = { name: "pod thread", cat: "root", self: 0, total: 0, kids: new Map() };
const child = (p, cat, name) => { const k = cat + "|" + name; let c = p.kids.get(k); if (!c) p.kids.set(k, c = { name, cat, self: 0, total: 0, kids: new Map() }); return c; };
const pathOf = new Map();
const treeNode = (id) => {
  let t = pathOf.get(id);
  if (t) return t;
  const [cat, name] = info.get(id), p = parent.get(id);
  t = cat === "root" || p === undefined ? tree : child(treeNode(p), cat, name);
  pathOf.set(id, t);
  return t;
};
const NATIVE = { [LAZY]: "V8 compiles a function of the kernel or the CPU at its first call (Liftoff)", [MODULE]: "V8 compiles a module of the JIT (validation, Liftoff)", [READ]: "read of a layer (OPFS)" };
const flat = new Map();
{
  let t = profile.startTime / 1000 - go;
  for (let i = 0; i < profile.samples.length; i++) {
    const ms = profile.timeDeltas[i] / 1000;
    t += ms;
    if (t < w0 || t > w1) continue;
    const id = profile.samples[i];
    let [cat, name] = info.get(id), node;
    if (cat === "native" || cat === "host" && name === "(garbage collector)") {
      const c = covered(t);
      if (c) { cat = c === READ ? "host" : c; name = NATIVE[c]; node = child(tree, cat, name); }
    }
    node ??= treeNode(id);
    node.self += ms;
    if (cat === "root") cat = "native";
    pod[CATS.indexOf(cat)][Math.min(podN - 1, Math.floor((t - w0) / podBucket))] += ms;
    if (t >= 0 && t <= at.done - go) { totals[cat] += ms; const k = cat + "|" + name; flat.set(k, (flat.get(k) ?? 0) + ms); }
  }
}
const sum = (n) => { n.total = n.self; for (const k of n.kids.values()) n.total += sum(k); return n.total; };
sum(tree);
// [name, category, ms of its own, children]: a child below 0.2 % of the tree is left out
const floor = tree.total * 0.002;
const pack = (n) => [n.name, n.cat, r1(n.self), [...n.kids.values()].filter((k) => k.total >= floor).sort((a, b) => b.total - a.total).map(pack)];

// --- the threads of the browser ---
const thBucket = Math.max(20, nice((w1 - w0) / 160)), threadBuckets = Math.ceil((w1 - w0) / thBucket);
const TH = ["pod", "turbofan", "pool", "tab", "browser", "recorder"];
const threads = TH.map(() => new Float32Array(threadBuckets));
const spread = (series, a, b, ms) => {
  // ms of CPU between a and b, by bucket
  if (b <= w0 || a >= w1 || ms <= 0) return;
  const len = Math.max(b - a, 1e-6);
  for (let i = Math.max(0, Math.floor((a - w0) / thBucket)); i < threadBuckets && w0 + i * thBucket < b; i++) {
    const lo = Math.max(a, w0 + i * thBucket), hi = Math.min(b, w0 + (i + 1) * thBucket);
    if (hi > lo) series[i] += ms * (hi - lo) / len;
  }
};
for (const t of th.threads) {
  const kind = t.tid === podTid ? "pod" : t.name.startsWith("v8:ProfEvnt") || t.name.startsWith("PerfettoTrace") ? "recorder" : t.pid !== podPid ? "browser" : t.name.startsWith("ThreadPool") ? "pool" : "tab";
  for (let i = 0; i < t.cpu.length; i += 2) {
    const k = t.cpu[i];
    spread(threads[TH.indexOf(kind)], (th.times[k - 1] ?? th.times[k] - 20) - go, th.times[k] - go, t.cpu[i + 1]);
  }
}
// TurboFan runs on threads of the pool: its events give the CPU time
let turbofan = 0, turbofanUnits = 0;
const fan = new Float32Array(threadBuckets);
for (const e of trace) {
  if (e.ph !== "X" || e.name !== "wasm.TopTierCompilation" || e.pid !== podPid) continue;
  spread(fan, e.ts / 1000 - go, (e.ts + e.dur) / 1000 - go, (e.tdur ?? e.dur) / 1000);
  if (e.ts / 1000 - go >= 0 && e.ts / 1000 <= at.done) { turbofan += (e.tdur ?? e.dur) / 1000; turbofanUnits++; }
}
for (let i = 0; i < threadBuckets; i++) {
  const f = Math.min(fan[i], threads[TH.indexOf("pool")][i]);
  threads[TH.indexOf("turbofan")][i] = f;
  threads[TH.indexOf("pool")][i] -= f;
}
const windowCpu = (series) => { let s = 0; for (let i = 0; i < threadBuckets; i++) { const a = w0 + i * thBucket; if (a + thBucket > 0 && a < at.done - go) s += series[i]; } return s; };

// --- what V8 compiled on the thread of the pod ---
const compiled = { lazy: { functions: 0, ms: 0, bytes: 0 }, modules: { count: 0, ms: 0, bytes: 0 } };
for (const e of trace) {
  if (e.ph !== "X" || e.tid !== podTid) continue;
  const t = e.ts / 1000 - go;
  if (t < 0 || t > at.done - go) continue;
  if (e.name === "wasm.CompileLazy") { const c = e.args?.func_index === 0 ? compiled.modules : compiled.lazy; c.ms += e.dur / 1000; if (c === compiled.lazy) c.functions++; }
  else if (e.name === "wasm.SyncCompile") { compiled.modules.ms += e.dur / 1000; compiled.modules.count++; }
  else if (e.name === "wasm.SyncInstantiate") compiled.modules.ms += e.dur / 1000;
  else if (e.name === "wasm.CompileBaseline") (e.args?.funcIndex === 0 ? compiled.modules : compiled.lazy).bytes += e.args?.bodySize ?? 0;
}

// --- instructions and modules over time ---
const heat = round.heat;
const tickAt = (h, k) => h.t0 - run.epoch - go + h.ticks[k][0];
const ticks = heat.ticks.map((t, k) => [r1(tickAt(heat, k)), t[1], t[2], t[3]]);

const out = {
  workload: run.wl, podMs: Math.round(at.done - go), bootMs: Math.round(go - at.boot), window: [r1(w0), r1(w1)],
  cpuMs: Math.round(threads.slice(0, 5).reduce((a, s) => a + windowCpu(s), 0)), recorderMs: Math.round(windowCpu(threads[5])),
  turbofanMs: Math.round(turbofan), turbofanUnits,
  compiled: { lazy: { functions: compiled.lazy.functions, ms: r1(compiled.lazy.ms), bytes: compiled.lazy.bytes }, modules: { count: compiled.modules.count, ms: r1(compiled.modules.ms), bytes: compiled.modules.bytes } },
  instructions: heat.ticks.at(-1)[1], modules: heat.ticks.at(-1)[2], moduleBytes: heat.ticks.at(-1)[3],
  reads: { count: reads.length / 2, ms: r1(reads.reduce((a, v, i) => a + (i % 2 ? v : 0), 0)), mib: r1(round.readMB) },
  totals: Object.fromEntries(Object.entries(totals).map(([k, v]) => [k, r1(v)])),
  pod: { bucket: podBucket, cats: CATS, series: pod.map((s) => [...s].map(r2)) },
  threads: { bucket: thBucket, cats: TH, series: threads.map((s) => [...s].map(r2)) },
  ticks,
  flame: pack(tree),
  top: [...flat].sort((a, b) => b[1] - a[1]).slice(0, 40).map(([k, v]) => [k.split("|")[1], k.split("|")[0], r1(v)]),
};

// --- the pages of code ---
if (profDir && profDir !== "-") {
  const prun = read(profDir, "run.json"), ph = prun.result.rounds[0].heat;
  // the files of the image by the hash of each 4 KiB
  const blocks = new Map(), files = [];
  const manifest = read(imageDir, "manifest.json");
  for (const l of manifest.layers) {
    const id = l.digest.replace("sha256:", ""), tar = fs.readFileSync(path.join(imageDir, id + ".tar"));
    for (const [name, type, , , , , size, offset] of read(imageDir, id + ".tar.index.json")) {
      if (type !== "0" || size < 64) continue;
      const data = new Uint8Array(Math.ceil(size / 4096) * 4096);
      data.set(tar.subarray(offset, offset + size));
      const u32 = new Uint32Array(data.buffer), file = files.push({ name: "/" + name, data }) - 1;
      for (let b = 0; b < data.length; b += 4096) blocks.set(pageHash(u32, b >>> 2), [file, b]);
    }
  }
  // the symbols of an ELF file: [file offset, size, name], sorted
  const symbols = (f) => {
    if (f.syms) return f.syms;
    const d = new DataView(f.data.buffer), u8 = f.data, syms = [];
    f.syms = syms;
    if (d.getUint32(0) !== 0x7f454c46 || u8[4] !== 2) return syms;
    const n64 = (o) => Number(d.getBigUint64(o, true));
    const phoff = n64(32), shoff = n64(40), phentsize = d.getUint16(54, true), phnum = d.getUint16(56, true), shentsize = d.getUint16(58, true), shnum = d.getUint16(60, true);
    const loads = [];
    for (let i = 0; i < phnum; i++) { const o = phoff + i * phentsize; if (d.getUint32(o, true) === 1) loads.push([n64(o + 16), n64(o + 8), n64(o + 32)]); }
    const offsetOf = (v) => { for (const [va, off, sz] of loads) if (v >= va && v < va + sz) return v - va + off; return -1; };
    if (!shoff || shoff + shnum * shentsize > u8.length) return syms;
    for (let i = 0; i < shnum; i++) {
      const o = shoff + i * shentsize, type = d.getUint32(o + 4, true);
      if (type !== 2 && type !== 11) continue;
      const off = n64(o + 24), size = n64(o + 32), link = d.getUint32(o + 40, true), str = n64(shoff + link * shentsize + 24);
      for (let s = off; s + 24 <= off + size && s + 24 <= u8.length; s += 24) {
        if ((u8[s + 4] & 15) !== 2) continue;
        const value = n64(s + 8), fileOffset = offsetOf(value);
        if (fileOffset < 0) continue;
        let e = str + d.getUint32(s, true), name = "";
        while (u8[e] && name.length < 80) name += String.fromCharCode(u8[e++]);
        syms.push([fileOffset, n64(s + 16), name]);
      }
    }
    syms.sort((a, b) => a[0] - b[0]);
    return syms;
  };
  const symbolAt = (f, off) => {
    const s = symbols(f);
    let lo = 0, hi = s.length - 1, hit = -1;
    while (lo <= hi) { const m = (lo + hi) >> 1; if (s[m][0] <= off) { hit = m; lo = m + 1; } else hi = m - 1; }
    if (hit < 0) return null;
    // inside the symbol, or after the last one that has a name (a function without a symbol)
    return off < s[hit][0] + Math.max(s[hit][1], 4) ? s[hit][2] : `(no symbol, after ${s[hit][2]})`;
  };
  const where = ph.pages.map((p) => blocks.get(p.hash) ?? null);
  const ANON = "(memory of the program: code that it made itself)";
  const fileOf = (i) => where[i] ? files[where[i][0]].name : ANON;

  // the time of the record that ships at a count of instructions
  const base = heat.ticks.map((t, k) => [t[1], tickAt(heat, k)]);
  const timeAt = (icount) => {
    if (icount <= base[0][0]) return base[0][1];
    for (let k = 1; k < base.length; k++) if (icount <= base[k][0]) { const [i0, t0] = base[k - 1], [i1, t1] = base[k]; return t0 + (t1 - t0) * (icount - i0) / Math.max(i1 - i0, 1); }
    return base.at(-1)[1];
  };
  const hBucket = Math.max(podBucket, nice((w1 - w0) / 130)), hN = Math.ceil((w1 - w0) / hBucket);
  const byFile = new Map(), byPage = new Map();
  const cell = (map, key) => { let r = map.get(key); if (!r) map.set(key, r = [new Float64Array(hN), new Float64Array(hN), 0, Infinity]); return r; };
  const put = (row, how, a, b, n) => {
    row[2] += n;
    if (a < row[3]) row[3] = a;
    const len = Math.max(b - a, 1e-6);
    for (let i = Math.max(0, Math.floor((a - w0) / hBucket)); i < hN && w0 + i * hBucket < b; i++) {
      const lo = Math.max(a, w0 + i * hBucket), hi = Math.min(b, w0 + (i + 1) * hBucket);
      if (hi > lo) row[how][i] += n * (hi - lo) / len;
    }
  };
  let last = timeAt(0);
  for (const s of ph.samples) {
    const t = timeAt(ph.ticks[s[0]][1]);
    for (let k = 1; k < s.length; k += 3) {
      const i = s[k];
      for (const how of [0, 1]) {
        const n = s[k + 1 + how];
        if (!n) continue;
        put(cell(byFile, fileOf(i)), how, last, Math.max(t, last + 0.01), n);
        put(cell(byPage, i), how, last, Math.max(t, last + 0.01), n);
      }
    }
    last = t;
  }
  const all = [...byFile.values()].reduce((a, r) => a + r[2], 0);
  const compact = (a) => [...a].map((v) => Math.round(v / 1000));   // thousands of instructions
  const fileRows = [...byFile].sort((a, b) => b[1][2] - a[1][2]);
  const keep = fileRows.slice(0, 16), rest = fileRows.slice(16);
  if (rest.length) {
    const r = [new Float64Array(hN), new Float64Array(hN), 0, 0];
    for (const [, x] of rest) { for (let i = 0; i < hN; i++) { r[0][i] += x[0][i]; r[1][i] += x[1][i]; } r[2] += x[2]; }
    keep.push([`(${rest.length} other files)`, r]);
  }
  // pages: the ones that ran most, in the order of their file and their place in it
  const pageRows = [...byPage].sort((a, b) => b[1][2] - a[1][2]);
  const shown = pageRows.slice(0, 160);
  const fileRank = new Map(keep.map(([name], i) => [name, i]));
  shown.sort((a, b) => (fileRank.get(fileOf(a[0])) ?? 99) - (fileRank.get(fileOf(b[0])) ?? 99) || (where[a[0]]?.[1] ?? ph.pages[a[0]].addr) - (where[b[0]]?.[1] ?? ph.pages[b[0]].addr));
  let acc = 0, half = 0, ninety = 0;
  pageRows.forEach(([, r], k) => { acc += r[2]; if (!half && acc >= all * 0.5) half = k + 1; if (!ninety && acc >= all * 0.9) ninety = k + 1; });
  // functions: the instructions of modules by their symbol, the ones of the interpreter by their file
  const fn = new Map();
  const addFn = (name, file, how, n) => { const k = file + "|" + name; const r = fn.get(k) ?? [name, file, 0, 0]; r[2 + how] += n; fn.set(k, r); };
  for (const row of ph.insns) {
    const i = row[0], w = where[i];
    for (let k = 1; k < row.length; k += 2) {
      addFn(w ? symbolAt(files[w[0]], w[1] + row[k] * 4) ?? "(no symbol)" : "(no symbol)", fileOf(i), 1, row[k + 1]);
    }
  }
  ph.pages.forEach((p, i) => { if (p.interp) addFn("(by page only: the interpreter does not count per instruction)", fileOf(i), 0, p.interp); });
  const interpAll = ph.pages.reduce((a, p) => a + p.interp, 0), moduleAll = ph.pages.reduce((a, p) => a + p.module, 0);
  out.heat = {
    bucket: hBucket, instructions: Math.round(all), interp: Math.round(interpAll), module: Math.round(moduleAll),
    pages: ph.pages.length, pagesWithModule: ph.insns.length, pagesHalf: half, pagesNinety: ninety, podMsProf: Math.round(prun.at.done - prun.at.go),
    files: keep.map(([name, r]) => ({ name, total: Math.round(r[2]), interp: compact(r[0]), module: compact(r[1]) })),
    rows: shown.map(([i, r]) => ({ file: fileOf(i), offset: where[i]?.[1] ?? null, symbol: where[i] ? symbolAt(files[where[i][0]], where[i][1]) : null, total: Math.round(r[2]), interp: compact(r[0]), module: compact(r[1]) })),
    shownShare: r1(shown.reduce((a, [, r]) => a + r[2], 0) / all * 100),
    functions: [...fn.values()].sort((a, b) => b[2] + b[3] - a[2] - a[3]).slice(0, 60).map(([name, file, i, m]) => [name, file, Math.round(i), Math.round(m)]),
  };
}
process.stdout.write(JSON.stringify(out));
