#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// One module for all CPUs of a machine (src/smp.rs), from the builds for two of them:
//
//   anycpu.mjs <build for CPU 1> <build for CPU 2> <out.wasm>
//
// The statics and tables of CPU n are in [n * 16 MiB, (n + 1) * 16 MiB) of the memory that all CPUs
// share, and a build has them at fixed addresses. So the builds for two CPUs are the same but for
// these addresses, which are 16 MiB apart. The module that comes out takes them from a constant
// that it imports, `env.base`: n * 16 MiB. A browser compiles it once and not once per CPU, and a CPU
// that starts late has the optimised code of the others.
//
// The code model of Rust and LLVM for this (relocation-model=pic) needs a core library of its own,
// which only a nightly Rust builds.
import fs from "node:fs";

const CPU_SIZE = 0x0100_0000; // of src/layout.rs
const I32 = 0x7f, I64 = 0x7e, F32 = 0x7d, F64 = 0x7c, V128 = 0x7b;
const TYPE = 1, IMPORT = 2, GLOBAL = 6, EXPORT = 7, START = 8, CODE = 10, DATA = 11;
const LOCAL_GET = 0x20, LOCAL_SET = 0x21, GLOBAL_GET = 0x23, GLOBAL_SET = 0x24, I32_STORE = 0x36, I32_CONST = 0x41,
  I32_ADD = 0x6a, I32_MUL = 0x6c, END = 0x0b;

const unsigned = (n) => { const o = []; do { const x = n % 128; n = Math.floor(n / 128); o.push(n ? x | 128 : x); } while (n); return o; };
const signed = (n) => { const o = []; for (;;) { const x = n & 127; n >>= 7; if (n === (x & 64 ? -1 : 0)) { o.push(x); return o; } o.push(x | 128); } };

/** Reads a build from its begin to its end. */
class Reader {
  constructor(bytes, at = 0) { this.bytes = bytes; this.at = at; }
  byte() { return this.bytes[this.at++]; }
  unsigned() { let v = 0, m = 1, x; do { x = this.byte(); v += (x & 127) * m; m *= 128; } while (x & 128); return v; }
  signed() { let v = 0, s = 0, x; do { x = this.byte(); v |= (x & 127) << s; s += 7; } while (x & 128); return s < 32 && x & 64 ? v | -1 << s : v; }
  skip(n) { this.at += n; }
  name() { this.skip(this.unsigned()); }
  slice(from, to = this.at) { return this.bytes.subarray(from, to); }

  /** the sections: Map of id -> [begin, end], without the custom ones, and in their order */
  sections() {
    const all = [];
    for (this.at = 8; this.at < this.bytes.length;) {
      const id = this.byte(), size = this.unsigned();
      all.push({ id, from: this.at, to: this.at + size });
      this.skip(size);
    }
    return all;
  }

  /**
   * The next instruction: {op, value} of an i32.const, {op, align, offset} of an access to the memory and
   * where the lane is, else {op}. op is 0xfd00 and up for the instructions with a prefix.
   */
  instruction() {
    const i = { op: this.byte() }, { op } = i;
    const access = () => { i.align = this.unsigned(); i.offset = this.unsigned(); i.rest = this.at; };
    if (op === 0x02 || op === 0x03 || op === 0x04) this.signed(); // the type of a block
    else if (op === 0x0c || op === 0x0d || op === 0x10 || (op >= 0x20 && op <= 0x26) || op === 0xd2) i.index = this.unsigned();
    else if (op === 0x0e) for (let n = this.unsigned(); n >= 0; n--) this.unsigned(); // br_table
    else if (op === 0x11) { this.unsigned(); this.unsigned(); } // call_indirect
    else if (op === 0x1c) this.skip(this.unsigned());
    else if (op >= 0x28 && op <= 0x3e) access();
    else if (op === 0x3f || op === 0x40 || op === 0xd0) this.skip(1);
    else if (op === I32_CONST) i.value = this.signed();
    else if (op === 0x42) while (this.byte() & 128); // i64.const
    else if (op === 0x43) this.skip(4);
    else if (op === 0x44) this.skip(8);
    else if (op === 0xfc) {
      const sub = this.unsigned();
      i.op = op << 8 | sub;
      if (sub === 10) this.skip(2); // memory.copy
      else if (sub === 11) this.skip(1); // memory.fill
      else if (sub > 7) throw new Error(`an unknown instruction: fc ${sub}`);
    } else if (op === 0xfd) { // vectors
      const sub = this.unsigned();
      i.op = op << 8 | sub;
      if (sub <= 11 || sub === 92 || sub === 93) access();
      else if (sub >= 84 && sub <= 91) { access(); this.skip(1); }
      else if (sub === 12 || sub === 13) this.skip(16);
      else if (sub >= 21 && sub <= 34) this.skip(1);
    } else if (op === 0xfe) { // atomics
      const sub = this.unsigned();
      i.op = op << 8 | sub;
      if (sub === 3) this.skip(1); // atomic.fence
      else access();
    } else if (!(op <= 0x01 || op === 0x05 || op === END || op === 0x0f || op === 0x1a || op === 0x1b || (op >= 0x45 && op <= 0xc4) || op === 0xd1)) {
      throw new Error(`an unknown instruction: ${op.toString(16)}`);
    }
    return i;
  }
}

// the types of the operands above the address of an access: they are stored, or compared and stored
function operands({ op }) {
  if (op >= 0x36 && op <= 0x3e) return [[I32, I64, F32, F64, I32, I32, I64, I64, I64][op - 0x36]];
  if (op === 0xfd0b || (op >= 0xfd54 && op <= 0xfd5b)) return [V128];
  if (op < 0xfe00) return [];
  const sub = op & 0xff, of = (n) => ([I32, I64, I32, I32, I64, I64, I64][n % 7]);
  if (sub === 0) return [I32]; // notify
  if (sub <= 2) return [sub === 1 ? I32 : I64, I64]; // wait
  if (sub <= 0x16) return []; // loads
  return sub <= 0x47 ? [of(sub - 0x17)] : [of(sub - 0x48), of(sub - 0x48)];
}

const [file1, file2, to] = process.argv.slice(2);
const one = new Reader(fs.readFileSync(file1)), two = new Reader(fs.readFileSync(file2));
const secs = one.sections(), others = two.sections();
if (secs.map((s) => s.id).join() !== others.map((s) => s.id).join()) throw new Error("the builds have other sections");
const enter = (id) => { const n = secs.findIndex((s) => s.id === id); one.at = secs[n].from; two.at = others[n].from; return secs[n]; };

// Both builds have the same number here.
function same(read = "unsigned") {
  const x = one[read](), y = two[read]();
  if (x !== y) throw new Error(`the builds differ: ${x} and ${y}, at ${one.at}`);
  return x;
}
// How a number depends on the CPU: it is value + times * base.
function split(x, y) {
  const times = (y - x | 0) / CPU_SIZE;
  if (!Number.isInteger(times)) throw new Error(`the builds differ: ${x} and ${y}, at ${one.at}`);
  return { value: x - times * CPU_SIZE | 0, times };
}

// ---- how many functions and globals are imported ----
const params = [], signatures = [];
let globals = 0;
enter(TYPE);
for (let n = one.unsigned(); n > 0; n--) {
  one.skip(1);
  const count = one.unsigned();
  one.skip(count);
  params.push(count);
  one.name(); // the results
}
enter(IMPORT);
for (let n = one.unsigned(); n > 0; n--) {
  one.name();
  one.name();
  const kind = one.byte();
  if (kind === 0) signatures.push(one.unsigned());
  else if (kind === 2) { if (one.unsigned() & 1) one.unsigned(); one.unsigned(); }
  else if (kind === 3) { one.skip(2); globals++; }
  else throw new Error(`an import of the kind ${kind}`);
}
const imported = signatures.length, BASE = globals; // the new import comes behind the others
enter(3);
for (let n = one.unsigned(); n > 0; n--) signatures.push(one.unsigned());
const globalIndex = (n) => unsigned(n < BASE ? n : n + 1);
enter(START);
const start = one.unsigned() - imported;

// value + times * base, for the initial value of a global and the address of a segment
function constant() {
  if (same("byte") !== I32_CONST) throw new Error("no constant");
  const { value, times } = split(one.signed(), two.signed());
  if (same("byte") !== END || times < 0 || times > 1) throw new Error("no constant");
  return { value, code: [...(times ? [GLOBAL_GET, ...unsigned(BASE)] : []), I32_CONST, ...signed(value), ...(times ? [I32_ADD] : []), END] };
}

// ---- the data: its pointers into the memory of the CPU are for base 0, and the start function adds the base ----
const pointers = [], segments = [];
enter(DATA);
for (let n = same(); n > 0; n--) {
  if (same() !== 0) throw new Error("a segment without an address");
  const { value: address, code } = constant(), size = same();
  const x = Buffer.from(one.slice(one.at, one.at + size)), y = Buffer.from(two.slice(two.at, two.at + size));
  for (let at = -address & 3; at + 4 <= size; at += 4) {
    if (x.readInt32LE(at) === y.readInt32LE(at)) continue;
    const { value, times } = split(x.readInt32LE(at), y.readInt32LE(at));
    if (times !== 1) throw new Error(`the data at ${address + at}`);
    pointers.push({ at: address + at, value });
    x.writeInt32LE(value, at);
    y.writeInt32LE(value, at);
  }
  if (!x.equals(y)) throw new Error("the data differs outside of its words");
  segments.push(Buffer.from([0, ...code, ...unsigned(size)]), x);
  one.skip(size);
  two.skip(size);
}

function convert(index) {
  const size = one.unsigned(), end = one.at + size;
  two.unsigned();
  const out = [], groups = [];
  let locals = params[signatures[imported + index]], from = one.at;
  const declared = one.at;
  let n = same();
  for (let k = n; k > 0; k--) { locals += same(); same("byte"); }
  const body = one.at;
  // another local for the base or an operand
  const names = new Map();
  const local = (name, type) => {
    if (!names.has(name)) { names.set(name, unsigned(locals++)); groups.push(1, type); }
    return names.get(name);
  };
  const base = () => [LOCAL_GET, ...local("base", I32)];
  from = body;
  const put = (at, code) => { out.push(one.slice(from, at), Buffer.from(code)); from = one.at; };
  while (one.at < end) {
    const at = one.at, x = one.instruction(), y = two.instruction();
    if (x.op !== y.op || x.index !== y.index) throw new Error(`function ${index}: the builds have other instructions`);
    if (x.op === GLOBAL_GET || x.op === GLOBAL_SET) put(at, [x.op, ...globalIndex(x.index)]);
    else if (x.value !== y.value) {
      const { value, times } = split(x.value, y.value);
      put(at, [I32_CONST, ...signed(value), ...base(), ...(times === 1 ? [] : [I32_CONST, ...signed(times), I32_MUL]), I32_ADD]);
    } else if (x.offset !== y.offset) {
      const { value, times } = split(x.offset, y.offset);
      if (times !== 1 || value < 0) throw new Error(`function ${index}: an access at ${x.offset} and ${y.offset}`);
      // the address is below the operands
      const above = operands(x).map((type, k) => local(`${type} ${k}`, type));
      const code = [...above.toReversed().flatMap((l) => [LOCAL_SET, ...l]), ...base(), I32_ADD, ...above.flatMap((l) => [LOCAL_GET, ...l])];
      put(at, [...code, ...(x.op > 0xff ? [x.op >> 8, ...unsigned(x.op & 0xff)] : [x.op]), ...unsigned(x.align), ...unsigned(value), ...one.slice(x.rest)]);
    }
  }
  if (index === start) {
    put(end - 1, [...pointers.flatMap(({ at, value }) => [...base(), ...base(), I32_CONST, ...signed(value), I32_ADD, I32_STORE, 2, ...unsigned(at)]), END]);
  }
  out.push(one.slice(from, end));
  n += groups.length / 2;
  const head = Buffer.concat([Buffer.from(unsigned(n)), one.slice(declared + unsigned(n - groups.length / 2).length, body), Buffer.from(groups),
    Buffer.from(names.has("base") ? [GLOBAL_GET, ...unsigned(BASE), LOCAL_SET, ...names.get("base")] : [])]);
  const code = Buffer.concat([head, ...out]);
  return Buffer.concat([Buffer.from(unsigned(code.length)), code]);
}

// ---- the module ----
const vector = (n, parts) => Buffer.concat([Buffer.from(unsigned(n)), ...parts]);
const text = (x) => [x.length, ...Buffer.from(x)];
function rewrite({ id, from, to }, n) {
  if (id === 0) return one.slice(from, to);
  one.at = from;
  two.at = others[n].from;
  if (id === DATA) return vector(segments.length / 2, segments);
  if (id === IMPORT) return vector(one.unsigned() + 1, [one.slice(one.at, to), Buffer.from([...text("env"), ...text("base"), 3, I32, 0])]);
  if (id === GLOBAL) {
    const count = same();
    return vector(count, Array.from({ length: count }, () => Buffer.from([same("byte"), same("byte"), ...constant().code])));
  }
  if (id === EXPORT) {
    const count = same();
    return vector(count, Array.from({ length: count }, () => {
      const at = one.at;
      one.name();
      const name = one.slice(at), kind = one.byte(), index = one.unsigned();
      return Buffer.concat([name, Buffer.from([kind, ...(kind === 3 ? globalIndex(index) : unsigned(index))])]);
    }));
  }
  if (id === CODE) {
    const count = same();
    return vector(count, Array.from({ length: count }, (_, i) => convert(i)));
  }
  if (!one.slice(from, to).equals(two.slice(two.at, others[n].to))) throw new Error(`the builds have another section ${id}`);
  return one.slice(from, to);
}
const out = Buffer.concat([one.slice(0, 8), ...secs.flatMap((s, n) => {
  const body = rewrite(s, n);
  return [Buffer.from([s.id, ...unsigned(body.length)]), body];
})]);
new WebAssembly.Module(out);
fs.writeFileSync(to, out);
