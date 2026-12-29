// SPDX-License-Identifier: MIT
// Another thread compiles the hot pages of the programs (cpu/src/ahead.rs), and the thread of the
// machine goes on in the interpreter meanwhile. One is enough for all machines of a browser tab: it
// knows nothing of them but what comes with a page.
//
// It keeps the modules for a while. A machine that runs the same code as one before gets them as soon
// as a page is warm, and nobody has to compile it again.
//
// The port between the two carries {cpu} first, the WebAssembly.Module of the CPU. Then pages go one
// way, as bytes, and {made, module, ms, known} the other way, in the same order. known: the numbers of
// the pages that came from any machine since the last message.
import { jitHost, modulesTable } from "./jit.ts";
import type { CompilerPort, Exports } from "./types.ts";

const PAGES = 256; // the memory of a CPU, in pages of Wasm
const BLOCK_MAPS = 0xe20000; // of ../cpu/src/layout.rs
const KEEP = 16 << 20; // bytes of the modules that are kept, and of what they were made of
const IDLE = 300000; // ms without a question, until they go

/** What a machine gets for a page: struct Answer as bytes, the module, and how long that took. */
interface Made { made: Uint8Array<ArrayBuffer>; module?: WebAssembly.Module; ms: number }
type Compile = (page: Uint8Array<ArrayBuffer>) => Made;
/** A module that the library keeps. source: without the maps and callees. by: the number of the last machine that used it. */
interface Page { source: Uint32Array; answer: Uint32Array<ArrayBuffer>; module: WebAssembly.Module; by: number; bytes: number }

// What the CPU sends of a page, and what it gets, in words of 32 bits: struct Source of
// ../cpu/src/jit.rs and struct Answer of ../cpu/src/ahead.rs. RAN is a bit per instruction that ran,
// MARKS one per instruction that a jump went to. A call of a small function in another page is
// CALLEE: the instruction that calls it, the place of the function, how many instructions, and these.
const ID = 0, SLOT = 1, ASK = 2, HASH = 3, CODE = 4, RAN = CODE + 1024, MARKS = RAN + 32, MAPS = MARKS + 32, CALLEES = MAPS + 1024;
const CALLEE = CALLEES + 1, CALLEE_WORDS = 11, MOST_CALLEES = 128;
const END = (source: Uint32Array) => CALLEE + source[CALLEES] * CALLEE_WORDS;
const THAT = 1, OWN = 2; // ASK: only the module that there is, one for this machine alone (and more)
const LENGTH = 3; // of the module in bytes, of struct a64_made in ../cpu/include/a64_cpu.h
const MADE = 39, ALL = 1, NONE = 2; // the words of ID, SLOT and struct a64_made, and then the kind
const MADE_RAN = MADE + 1, MADE_CALLEES = MADE_RAN + 32;

/**
 * The compiler of that thread.
 * @returns
 *   its instance of the CPU; what makes a module of a page; what a machine asks (see library)
 */
export async function compiler(cpu: WebAssembly.Module) {
  const memory = new WebAssembly.Memory({ initial: PAGES }), u8 = new Uint8Array(memory.buffer), no = () => 0;
  const jit = jitHost(memory);
  const { exports: x } = (await WebAssembly.instantiate(cpu, { env: { memory }, cpu: { now: no, jit: jit.jit, ahead: no, ready: no, turn: no, known: no } })) as { exports: Exports };
  jit.table = x.__indirect_function_table;
  const source = x.a64_source();

  // V8 compiles a function at its first call, so each module runs once, in a memory of its own: from
  // an instruction that is no entry it leaves at once. The machine gets the module with its code.
  const env = { memory: new WebAssembly.Memory({ initial: PAGES }), table: new WebAssembly.Table({ initial: 1, element: "anyfunc" }), modules: modulesTable() };
  const maps = new Uint8Array(env.memory.buffer, BLOCK_MAPS, 1024 * 1024);
  const run = (module: WebAssembly.Module, map: number, starts: Uint32Array) => {
    const w = starts.findIndex((bits) => bits !== 0xffffffff);
    if (w < 0) return;
    const i = 32 * w + 31 - Math.clz32(~starts[w]);
    if (map) maps[(map - 1) * 1024 + i] = 255; // no block
    (new WebAssembly.Instance(module, { env }).exports.f as (...args: unknown[]) => unknown)(0, BigInt(4 * i), 1, 0);
  };

  // page: the bytes of a Source. made: the ones of an Answer, for this machine alone
  const compile = (page: Uint8Array): Made => {
    const t = performance.now();
    u8.set(page, source);
    const at = x.a64_compile(), made = u8.slice(at, at + 4 * (MADE + 1));
    const words = new Uint32Array(made.buffer), [, , code, len, , map] = words;
    let module;
    if (len) {
      try {
        module = new WebAssembly.Module(u8.subarray(code, code + len));
        run(module, map, words.subarray(7, MADE));
      } catch (e) {
        jit.failed(e, u8.slice(code, code + len));
      }
    }
    if (!module) words[LENGTH] = 0;
    return { made, module, ms: performance.now() - t };
  };
  return { x, u8, compile, ...library(compile) };
}

/** The modules of all machines: {machine: adds one, {get, news}; forget: gives all modules up}. */
export function library(compile: Compile, most = KEEP) {
  // by HASH, the ones that were used last at the end: {source (without the maps and callees), answer, module, bytes,
  // by: the number of the last machine that used it}
  const pages = new Map<number, Page>();
  const hashes: number[] = []; // of all pages that came, in turn
  let bytes = 0, machines = 0;

  const find = (page: Uint32Array, by: number) => {
    const there = pages.get(page[HASH])!;
    for (let i = CODE; i < RAN; i++) if (there?.source[i] !== page[i]) return undefined;
    pages.delete(page[HASH]);
    pages.set(page[HASH], there);
    there.by = by;
    return there;
  };
  const drop = (hash: number) => {
    bytes -= pages.get(hash)?.bytes ?? 0;
    pages.delete(hash);
  };
  // What the oldest machine used last makes room, so its program finds at least the first modules at its next
  // start. No machine pushes out what it used itself: a program that has more than there is room for asks in
  // the same order at every start, and would find nothing.
  const keep = (hash: number, now: Page, there: Page | undefined) => {
    if (pages.get(hash) !== there) return false; // two pages with one number
    while (bytes - (there?.bytes ?? 0) + now.bytes > most) {
      let last: { hash: number; by: number } | undefined;
      for (const [hash, { by }] of pages) if (by <= (last?.by ?? now.by - 1)) last = { hash, by };
      if (!last) return false;
      drop(last.hash);
    }
    drop(hash);
    pages.set(hash, now);
    bytes += now.bytes;
    return true;
  };
  const answer = (page: Uint32Array, there: Page | undefined, ms = 0) => {
    const words = there?.answer.slice() ?? new Uint32Array(MADE + 1).fill(NONE, MADE);
    [words[ID], words[SLOT]] = page;
    return { made: new Uint8Array(words.buffer), module: there?.module, ms };
  };

  const machine = () => {
    const by = ++machines;
    let heard: number | undefined;
    return {
      /** The answer to a page. */
      get(sent: Uint8Array<ArrayBuffer>) {
        const page = new Uint32Array(sent.buffer, sent.byteOffset, sent.length >> 2);
        if (page[ASK] >= OWN) return compile(sent);
        const there = find(page, by);
        if (page[ASK] === THAT || (there && hasAll(there.source, page))) return answer(page, there);
        const source = there ? both(page, there) : page;
        const { made, module, ms } = compile(new Uint8Array(source.buffer, source.byteOffset, source.byteLength));
        if (!module) return { made, module, ms };
        const now = { source: source.slice(0, MAPS), answer: answerOf(source, made), module, by } as Page;
        now.bytes = new Uint32Array(made.buffer)[LENGTH] + now.source.byteLength + now.answer.byteLength;
        const kept = keep(page[HASH], now, there);
        if (there) return answer(page, now, ms);
        if (kept) hashes.push(page[HASH]);
        return { made, module, ms };
      },
      /** The numbers of the pages that came since the last call, at first of all that are there. */
      news() {
        const from = heard;
        heard = hashes.length;
        return from === undefined ? [...pages.keys()] : hashes.slice(from);
      },
    };
  };
  return { machine, forget() { pages.clear(); bytes = 0; } };
}

/** Is all that ran in the page in the module of the source, and each place where a jump went an entry of it? */
function hasAll(source: Uint32Array, page: Uint32Array) {
  for (let i = RAN; i < MAPS; i++) if (page[i] & ~source[i]) return false;
  return true;
}

/** The source of a module that has what ran in the page and what is in the module that is there. */
function both(page: Uint32Array, { source: old, answer }: Page) {
  const source = new Uint32Array(CALLEE + MOST_CALLEES * CALLEE_WORDS);
  source.set(page);
  for (let i = RAN; i < MAPS; i++) source[i] |= old[i];
  for (let at = MADE_CALLEES + 1; at < answer.length && source[CALLEES] < MOST_CALLEES; at += CALLEE_WORDS) {
    const callee = answer.subarray(at, at + CALLEE_WORDS);
    // a call has one function, and a place too
    let fits = true;
    for (let k = CALLEE; k < END(source); k += CALLEE_WORDS) {
      const place = source[k + 1] === callee[1], other = callee.some((word, i) => i > 1 && word !== source[k + i]);
      if (source[k] === callee[0] || (place && other)) fits = false;
    }
    if (fits) {
      source.set(callee, END(source));
      source[CALLEES]++;
    }
  }
  return source.slice(0, END(source));
}

/** struct Answer for all machines */
function answerOf(source: Uint32Array, made: Uint8Array<ArrayBuffer>) {
  const out = new Uint32Array(MADE_CALLEES + END(source) - CALLEES);
  out.set(new Uint32Array(made.buffer));
  out[MADE] = ALL;
  out.set(source.subarray(RAN, MARKS), MADE_RAN);
  out.set(source.subarray(CALLEES, END(source)), MADE_CALLEES);
  return out;
}

// The browser gives the memory of the modules back when it collects garbage, which it does not in a thread that
// has nothing to do. V8 does it before it says that there is no memory for a buffer.
function collect() {
  try {
    return new ArrayBuffer(2 ** 34);
  } catch {
    return null;
  }
}

let one: ReturnType<typeof compiler> | undefined, idle: ReturnType<typeof setTimeout> | undefined; // the compiler of this thread, and the timer until its modules go

/** Compiles for the machine at the other end of the port. An error of it is one of the worker (onerror). */
export function compileFor(port: CompilerPort) {
  let machine: ReturnType<ReturnType<typeof library>["machine"]> | undefined;
  const answer = async ({ data }: MessageEvent) => {
    one ??= compiler(data.cpu);
    machine ??= (await one).machine();
    const made: Partial<Made> & { known?: Uint32Array } = data.cpu ? {} : machine.get(data);
    made.known = Uint32Array.from(machine.news());
    port.postMessage(made, made.made ? [made.made.buffer] : []);
  };
  port.onmessage = (e) => {
    clearTimeout(idle);
    idle = setTimeout(async () => {
      (await one!).forget();
      collect();
    }, IDLE);
    answer(e).catch((error) => { setTimeout(() => { throw error; }); });
  };
}

// An answer should be there so many ms after the other thread was done with the page.
const WAY = 0.1;
// Then the machine gives its thread away for a turn of the event loop, because messages come only
// there, and again after this time, so often at most.
const AGAIN = 0.3, TURNS = 30;

/**
 * The imports ahead, ready and known of the CPU of a machine.
 * @param port to the other thread
 */
export function aheadHost(memory: WebAssembly.Memory, cpu: WebAssembly.Module, port: CompilerPort, jit: ReturnType<typeof jitHost>) {
  const u8 = new Uint8Array(memory.buffer), u32 = new Uint32Array(memory.buffer), answers: Made[] = [], known = new Set<number>();
  const compiled: boolean[] = []; // of each question on its way: is it more than one for the module that there is?
  let due = 0, turns = 0;
  let work = 0.5; // ms of the other thread for a page
  port.onmessage = ({ data }) => {
    for (const hash of data.known ?? []) known.add(hash);
    if (data.made) answers.push(data);
  };
  port.unref?.(); // it does not keep Node.js alive
  port.postMessage({ cpu });
  const next = (t: number) => { due = t + (compiled[0] ? work : 0) + WAY; turns = 0; };
  return {
    ahead: (at: number, len: number) => {
      const page = u8.slice(at, at + len);
      compiled.push(u32[(at >> 2) + ASK] !== THAT);
      port.postMessage(page, [page.buffer]);
      if (compiled.length === 1) next(performance.now());
    },
    ready: (at: number) => {
      const t = performance.now();
      if (!answers.length) {
        if (t < due || turns === TURNS) return 0;
        due = t + Math.max(AGAIN, work / 2);
        turns++;
        return 2;
      }
      const { made, module, ms } = answers.shift()!;
      u8.set(made, at);
      jit.module = module;
      if (ms) work += (ms - work) / 8;
      compiled.shift();
      next(t);
      return 1;
    },
    // Has another machine a module of the page with this number? 0: of any page?
    known: (hash: number) => Number(hash ? known.has(hash >>> 0) : known.size > 0),
  };
}
