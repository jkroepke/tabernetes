// node split.mjs <tabernetes.wasm> <hot.json> <dir>
//
// Takes the functions out of the binary that a first visit does not run, and
// puts them into modules of their own, <dir>/<n>.wasm. Fewer than a fifth of
// the functions run until the first pods are up. The others are a third of the
// download, and the page needs none of them for the prompt: it starts the first
// binary as soon as it is there, and instantiates one of the others when
// somebody needs a function of it (web/src/wasm.js), with the memory, the table
// and the globals of the first.
//
// All of the rest at once would take 1 s and 3 s of CPU time (the browser
// validates every function), and most of it never runs. So part 1 has what
// less usual commands use (the second list of train.mjs), and the others have
// the rest, in the order of the linker, which keeps packages together.
//
// Part 0 has no code, but the tables that Go has about all these functions
// (gotables.mjs), a third of the data. The page loads it as soon as it is
// there, and before any other part.
//
// Go keeps the state of a goroutine on its stack in the linear memory, so a
// function can start in one module and go on in another. All functions are
// in one table, at the index that Go uses as the PC. In the first module, a
// short function stands in for each cold one. Once the module of that one is
// there, it calls the real one through the table, and the table itself points
// to the real one too. Before that, it calls runtime.coldcall, and the
// goroutine waits (_runtime/cold_js.go).
import fs from "node:fs";
import { coldTables } from "./gotables.mjs";
import { HEADER, activeSegments, custom, dataSection, functionNames, importCount, memory, name, readLEB, readSLEB, section, sections, sLEB, uLEB } from "./wasmbin.mjs";

const PART = 10e6; // bytes of code in a part
const [wasmPath, hotPath, coldDir] = process.argv.slice(2);
const wasm = fs.readFileSync(wasmPath);
const secs = sections(wasm);
const body = (id) => secs.find((s) => s.id === id)?.body;

// ---- what is in the binary ----
const I32 = 0x7f, FUNC = 0x70;
const types = []; // "params>results"
{
  let [n, p] = readLEB(body(1), 0);
  const b = body(1);
  const list = () => {
    let k;
    [k, p] = readLEB(b, p);
    p += k;
    return [...b.subarray(p - k, p)].join();
  };
  for (; n > 0; n--) {
    if (b[p++] !== 0x60) throw new Error("unexpected type");
    types.push(`${list()}>${list()}`);
  }
}
const imports = importCount(secs);
const typeOf = []; // of each function
{
  const b = body(3);
  let [n, p] = readLEB(b, 0);
  for (let t; n > 0; n--) { [t, p] = readLEB(b, p); typeOf.push(t); }
}
const code = []; // the body of each function, with its locals
{
  const b = body(10);
  let [n, p] = readLEB(b, 0);
  for (let k; n > 0; n--) { [k, p] = readLEB(b, p); code.push(b.subarray(p, p + k)); p += k; }
}
const names = functionNames(secs);
// The table: slot i is function i, without the imports.
{
  const b = body(9);
  const [n, p] = readLEB(b, 0);
  if (n !== 1 || b[p] !== 0 || b[p + 1] !== 0x41 || b[p + 2] !== 0 || b[p + 3] !== 0x0b) throw new Error("unexpected table");
  let [count, q] = readLEB(b, p + 4), f;
  if (count !== code.length) throw new Error("unexpected table");
  for (let i = 0; i < count; i++) {
    [f, q] = readLEB(b, q);
    if (f !== imports + i) throw new Error("unexpected table");
  }
}
const globals = []; // their types
{
  const b = body(6);
  let [n, p] = readLEB(b, 0);
  for (; n > 0; n--) {
    globals.push(b[p]);
    p = readSLEB(b, p + 3)[1] + 1; // mutable, i32.const or i64.const, the value, end
  }
}

// ---- hot and cold ----
const trained = JSON.parse(fs.readFileSync(hotPath, "utf8"));
const hot = new Set(trained.first), later = new Set(trained.later);
const GO = types.indexOf(`${I32}>${I32}`); // the type of a Go function: PC_B, and whether the stack unwinds
// Code that must not wait: the runtime, the packages that it and JavaScript
// call into, and our own, whose functions JavaScript calls. The linker writes
// "_" for every character of a name that is no letter, digit or dot.
const ALWAYS = new RegExp(`^(${[
  "runtime|internal_\\w+|syscall|syscall_js|sync|sync_atomic|reflect|math|math_bits|unsafe|time|errors|unicode_utf8|main|type_",
].join("|")})\\.|^[^.]*$`); // without a dot: assembly and the start of the program
// What a visitor needs varies a little with the timing: small functions, and
// Swap of sort.Interface, stay with the ones that ran of the same type or package.
const near = (n) => n.slice(0, n.lastIndexOf("."));
const varies = (list) => {
  const ran = new Set([...list].map((i) => near(names[i])));
  return (i) => (code[i].length <= 600 || names[i].endsWith(".Swap")) && ran.has(near(names[i]));
};
const nearFirst = varies(hot), nearLater = varies(later);
const parts = [[], []]; // the functions of each; part 0 has the tables
const partOf = new Int32Array(code.length).fill(-1), funcIndex = new Int32Array(code.length);
{
  let size = PART;
  for (let i = 0; i < code.length; i++) {
    if (hot.has(i) || typeOf[i] !== GO || ALWAYS.test(names[i]) || nearFirst(i)) continue;
    let part = 1;
    if (!later.has(i) && !nearLater(i)) {
      if (size >= PART) { parts.push([]); size = 0; }
      part = parts.length - 1;
      size += code[i].length;
    }
    partOf[i] = part;
    funcIndex[i] = parts[part].push(i) - 1;
  }
}
if (parts.length > 32) throw new Error("too many parts for the bits of the global");
const coldcall = names.findIndex((n) => /^runtime[._]coldcall$/.test(n));
if (coldcall < 0) throw new Error("the binary has no runtime.coldcall (patch.go)");

// ---- the modules of the cold functions ----
// call i in a cold function: the functions have other numbers there. One of
// the same part is called directly, any other through its slot in the table.
const closure = new Set(); // the functions that read their context
function rewrite(b, self) {
  const out = [];
  let from = 0, p = 0;
  const skip = () => { while (b[p++] & 0x80); };
  let n;
  [n, p] = readLEB(b, 0);
  for (; n > 0; n--) { skip(); p++; }
  while (p < b.length) {
    const at = p, op = b[p++];
    if (op === 0x10) {
      const [f, q] = readLEB(b, p);
      p = q;
      const i = f - imports;
      if (i < 0) throw new Error(`${names[self]} calls JavaScript, it must be in the first module`);
      out.push(b.subarray(from, at));
      out.push(partOf[i] === partOf[self]
        ? Buffer.concat([Buffer.from([0x10]), uLEB(funcIndex[i])])
        : Buffer.concat([Buffer.from([0x41]), sLEB(i), Buffer.from([0x11]), uLEB(typeOf[i]), Buffer.from([0])]));
      from = p;
    } else if (op === 0x23) { // global.get
      if (b[p] === 1) closure.add(self);
      skip();
    } else if (op === 0x02 || op === 0x03 || op === 0x04) skip(); // block type
    else if (op === 0x0c || op === 0x0d) skip(); // br, br_if
    else if (op === 0x0e) { // br_table
      let k;
      [k, p] = readLEB(b, p);
      for (; k >= 0; k--) skip();
    } else if (op === 0x11) { skip(); skip(); } // call_indirect
    else if (op >= 0x20 && op <= 0x24) skip(); // locals, global.set
    else if (op >= 0x28 && op <= 0x3e) { skip(); skip(); } // loads, stores
    else if (op === 0x3f || op === 0x40) p++; // memory.size, memory.grow
    else if (op === 0x41 || op === 0x42) skip(); // i32.const, i64.const
    else if (op === 0x43) p += 4;
    else if (op === 0x44) p += 8;
    else if (op === 0xfc) {
      const sub = b[p++];
      if (sub === 10) p += 2; // memory.copy
      else if (sub === 11) p += 1; // memory.fill
      else if (sub > 7) throw new Error(`${names[self]}: unknown instruction fc ${sub}`);
    } else if (!(op <= 0x01 || op === 0x05 || op === 0x0b || op === 0x0f || op === 0x1a || op === 0x1b || (op >= 0x45 && op <= 0xc4))) {
      throw new Error(`${names[self]}: unknown instruction ${op.toString(16)}`);
    }
  }
  out.push(b.subarray(from));
  return Buffer.concat(out);
}
const vec = (list) => Buffer.concat([uLEB(list.length), ...list]);
const codeSection = (list) => {
  const parts = [uLEB(list.length)];
  for (const b of list) parts.push(uLEB(b.length), b);
  return section(10, Buffer.concat(parts));
};
const memType = body(5).subarray(1); // after the count: the limits
const from = (n) => Buffer.concat([name("tabernetes"), name(n)]);
const module = (cold) => {
  const runs = []; // functions in a row: one element segment each
  for (const i of cold) {
    const last = runs[runs.length - 1];
    if (last && last.end === i) last.end++;
    else runs.push({ start: i, end: i + 1 });
  }
  return Buffer.concat([
    HEADER,
    section(1, body(1)),
    section(2, vec([
      Buffer.concat([from("mem"), Buffer.from([2]), memType]),
      Buffer.concat([from("table"), Buffer.from([1, FUNC, 0]), uLEB(code.length)]),
      ...globals.map((t, i) => Buffer.concat([from(`g${i}`), Buffer.from([3, t, 1])])),
    ])),
    section(3, vec(cold.map((i) => uLEB(typeOf[i])))),
    section(9, vec(runs.map(({ start, end }) => Buffer.concat([
      Buffer.from([0, 0x41]), sLEB(start), Buffer.from([0x0b]), uLEB(end - start),
      ...Array.from({ length: end - start }, (_, k) => uLEB(funcIndex[start + k])),
    ])))),
    codeSection(cold.map((i) => rewrite(code[i], i))),
  ]);
};
const memSize = readLEB(memType, 1)[0] * 65536;
const mem = memory(body(11), memSize);
const named = new Set(trained.named);
const tables = coldTables(mem, (i) => partOf[i] >= 0 && !named.has(i));
const modules = parts.map((cold, part) => (part ? module(cold) : tableModule()));
// Active segments put the tables in their places when it is instantiated. Two
// of them that are close to each other are one, with what is between them.
function tableModule() {
  const segments = [];
  for (const { start, end } of tables.ranges) {
    const last = segments[segments.length - 1];
    if (last && start - last.end <= 32) last.end = end;
    else segments.push({ start, end });
  }
  return Buffer.concat([
    HEADER,
    section(2, vec([Buffer.concat([from("mem"), Buffer.from([2]), memType])])),
    section(11, activeSegments(mem, segments)),
  ]);
}

// ---- the first module ----
// cold: a bit per part, set once the module is there. want: the part of the
// last cold function that was called before that, for the page, and above
// these 5 bits the function, for its log. tables: the address of a word that is
// 0 until the tables are there.
const COLD = globals.length, WANT = COLD + 1, DISPATCH = imports + code.length;
const stand = (i) => Buffer.concat([Buffer.from([0, 0x20, 0, 0x41]), sLEB(i), Buffer.from([0x41]), sLEB(partOf[i]), Buffer.from([0x10]), uLEB(DISPATCH + closure.has(i)), Buffer.from([0x0b])]);
// dispatch(pc_b, i, part) calls the cold function i, or puts its PC on the stack of
// the goroutine, like a call does with the return address, and calls coldcall.
// The context of a function that is no closure is left over from another call,
// so the garbage collector must not see it.
const dispatch = (context) => Buffer.concat([
  Buffer.from([0, 0x23]), uLEB(COLD), Buffer.from([0x20, 2, 0x76, 0x41, 1, 0x71]), // cold >> part & 1
  Buffer.from([0x04, I32, 0x20, 0, 0x20, 1, 0x11]), uLEB(GO), Buffer.from([0]),
  Buffer.from([0x05, 0x20, 1, 0x41, 5, 0x74, 0x20, 2, 0x72, 0x24]), uLEB(WANT), // i << 5 | part
  Buffer.from(context ? [] : [0x42, 0, 0x24, 1]), // CTXT = 0
  Buffer.from([0x23, 0, 0x41, 8, 0x6b, 0x24, 0]), // SP -= 8
  Buffer.from([0x23, 0, 0x42]), sLEB(-(1n << 63n)), // 1<<63 | i<<16 | pc_b
  Buffer.from([0x20, 1, 0xad, 0x42, 16, 0x86, 0x84, 0x20, 0, 0xad, 0x84, 0x37, 3, 0]),
  Buffer.from([0x41, 0, 0x10]), uLEB(imports + coldcall),
  Buffer.from([0x0b, 0x0b]),
]);
const add = (b, items) => { // to a section that is a vector
  const [n, p] = readLEB(b, 0);
  return Buffer.concat([uLEB(n + items.length), b.subarray(p), ...items]);
};
const rest = Buffer.from(mem);
for (const { start, end } of tables.ranges) rest.fill(0, start, end);
const data = dataSection(rest);
const out = [HEADER];
for (const s of secs) {
  if (s.id === 0) {
    if (s.name !== "name") out.push(custom(s.name, s.body));
  } else if (s.id === 1) out.push(section(1, add(s.body, [Buffer.from([0x60, 3, I32, I32, I32, 1, I32])])));
  else if (s.id === 3) out.push(section(3, add(s.body, [uLEB(types.length), uLEB(types.length)])));
  else if (s.id === 6) {
    out.push(section(6, add(s.body, [
      Buffer.from([I32, 1, 0x41, 0, 0x0b]), Buffer.from([I32, 1, 0x41, 0x7f, 0x0b]),
      Buffer.concat([Buffer.from([I32, 0, 0x41]), sLEB(tables.tables), Buffer.from([0x0b])]),
    ])));
  }
  else if (s.id === 7) out.push(section(7, add(s.body, [
    Buffer.concat([name("table"), Buffer.from([1, 0])]),
    Buffer.concat([name("cold"), Buffer.from([3]), uLEB(COLD)]),
    Buffer.concat([name("want"), Buffer.from([3]), uLEB(WANT)]),
    Buffer.concat([name("tables"), Buffer.from([3]), uLEB(WANT + 1)]),
  ])));
  else if (s.id === 11) out.push(section(11, data.body));
  else if (s.id === 12) out.push(section(12, uLEB(data.count)));
  else if (s.id === 10) out.push(codeSection([...code.map((b, i) => (partOf[i] < 0 ? b : stand(i))), dispatch(false), dispatch(true)]));
  else out.push(section(s.id, s.body));
}
const first = Buffer.concat(out);
await Promise.all([first, ...modules].map((m) => WebAssembly.compile(m))); // fails here, not in the browser
fs.writeFileSync(wasmPath, first);
fs.rmSync(coldDir, { recursive: true, force: true });
fs.mkdirSync(coldDir);
modules.forEach((m, i) => fs.writeFileSync(`${coldDir}/${i}.wasm`, m));
const mb = (list) => `${(list.reduce((n, m) => n + m.length, 0) / 1e6).toFixed(1)} MB`;
const cold = parts.reduce((n, p) => n + p.length, 0);
console.log(`split: ${code.length - cold} of ${code.length} functions stay in the first module (${mb([first])}), ${parts[1].length} go to part 1 (${mb([modules[1]])}), ${cold - parts[1].length} to ${parts.length - 2} others (${mb(modules.slice(2))}), their tables to part 0 (${mb([modules[0]])})`);
