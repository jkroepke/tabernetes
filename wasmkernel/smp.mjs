#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Makes modules for a machine with several CPUs, which are instances of the same modules in one
// shared memory (host/kernel.mjs):
//
//   smp.mjs cpu <in.wasm> <out.wasm>               the CPU of cpu/build-smp.sh
//   smp.mjs kernel <in.wasm> <out.wasm> [CPU ...]  a vmlinux.wasm with CONFIG_SMP
//
// The imported memory is a shared one: wasm-ld makes it that only when every object, the core
// library too, was built with atomics. The data segments of the kernel go into a custom section
// "data", because every instance would write them again. The modules of the CPUs may go along as
// "cpu0", "cpu1", ...: then one file is all that a page has to serve.
import fs from "node:fs";

// the number at b[at], and where it ends
function leb(b, at) {
  let v = 0, shift = 1, x;
  do { x = b[at++]; v += (x & 127) * shift; shift *= 128; } while (x & 128);
  return [v, at];
}

// the sections of a module
function* sections(b) {
  for (let at = 8; at < b.length;) {
    const start = at, id = b[at], [len, body] = leb(b, at + 1);
    at = body + len;
    yield { id, start, body, end: at };
  }
}

// where the limits of the imported memory are: their flags, and the byte behind them
function memoryImport(b) {
  for (const { id, body } of sections(b)) {
    if (id !== 2) continue;
    let n, at = body;
    const skip = () => { at = leb(b, at)[1]; };
    const name = () => { let len; [len, at] = leb(b, at); at += len; };
    for ([n, at] = leb(b, at); n; n--) {
      name(); name();
      const kind = b[at++], limits = () => { const flags = b[at++]; skip(); if (flags & 1) skip(); };
      if (kind === 0) skip();
      else if (kind === 1) { if (b[at] === 0x64 || b[at] === 0x63) at++; skip(); limits(); }
      else if (kind === 2) { const flags = at; limits(); return { flags, end: at }; }
      else if (kind === 3) at += 2;
      else throw new Error(`an import of the kind ${kind}`);
    }
  }
  throw new Error("the module imports no memory");
}

const num = (v) => { const o = []; do { const x = v % 128; v = Math.floor(v / 128); o.push(v ? x | 128 : x); } while (v); return o; };
const section = (id, ...parts) => { const body = Buffer.concat(parts); return Buffer.concat([Uint8Array.from([id, ...num(body.length)]), body]); };
const custom = (name, ...parts) => section(0, Uint8Array.from([name.length]), Buffer.from(name), ...parts);

function share(b, change = () => undefined) {
  const { flags, end } = memoryImport(b), [min] = leb(b, flags + 1);
  const out = [b.subarray(0, 8)];
  for (const s of sections(b)) {
    if (s.id === 2) out.push(section(2, b.subarray(s.body, flags), Uint8Array.from([3, ...num(min), ...num(65536)]), b.subarray(end, s.end)));
    else out.push(change(s) ?? b.subarray(s.start, s.end));
  }
  return Buffer.concat(out);
}

// [address u32, length u32, bytes] of each active segment of a data section
function segments(b, { body }) {
  const out = [];
  let [n, at] = leb(b, body);
  for (; n; n--) {
    if (b[at] !== 0 || b[at + 1] !== 0x41) throw new Error("a data segment that is not at a constant address");
    // i32.const is signed: the kernel is below 2 GiB
    const [to, ex] = leb(b, at + 2);
    if (b[ex] !== 0x0b) throw new Error("the address of a data segment is not a constant");
    const [len, from] = leb(b, ex + 1), head = Buffer.alloc(8);
    head.writeUInt32LE(to, 0);
    head.writeUInt32LE(len, 4);
    out.push(head, b.subarray(from, from + len));
    at = from + len;
  }
  return out;
}

const [what, from, to, ...cpus] = process.argv.slice(2);
const b = fs.readFileSync(from);
let out;
if (what === "cpu") out = share(b);
else if (what === "kernel") {
  out = share(b, (s) => (s.id === 11 ? custom("data", ...segments(b, s)) : s.id === 12 ? Buffer.alloc(0) : undefined));
  out = Buffer.concat([out, ...cpus.map((f, i) => custom(`cpu${i}`, fs.readFileSync(f)))]);
}
else throw new Error("usage: smp.mjs cpu|kernel <in.wasm> <out.wasm> [CPU ...]");
new WebAssembly.Module(out);
fs.writeFileSync(to, out);
