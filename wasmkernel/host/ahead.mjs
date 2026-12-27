// SPDX-License-Identifier: MIT
// Another thread compiles the hot pages of the programs (cpu/src/ahead.rs), and the thread of the
// machine goes on in the interpreter meanwhile. One is enough for all machines of a browser tab: it
// knows nothing of them but what comes with a page.
//
// The port between the two carries {cpu} first, the WebAssembly.Module of the CPU. Then pages go one
// way, as bytes, and {made, module, ms} the other way, in the same order.
import { jitHost, modulesTable } from "./jit.mjs";

const PAGES = 256; // the memory of a CPU, in pages of Wasm
const BLOCK_MAPS = 0xe20000; // of ../cpu/src/layout.rs
const MADE = 156; // struct a64_made of ../cpu/include/a64_cpu.h

/**
 * The compiler of that thread.
 * @param {WebAssembly.Module} cpu
 * @returns {Promise<{x: WebAssembly.Exports, u8: Uint8Array, compile: (page: Uint8Array) => {made: Uint8Array, module?: WebAssembly.Module, ms: number}}>}
 *   its instance of the CPU, and what makes a module
 */
export async function compiler(cpu) {
  const memory = new WebAssembly.Memory({ initial: PAGES }), u8 = new Uint8Array(memory.buffer), no = () => 0;
  const jit = jitHost(memory);
  const { exports: x } = await WebAssembly.instantiate(cpu, { env: { memory }, cpu: { now: no, jit: jit.jit, ahead: no, ready: no, turn: no } });
  jit.table = x.__indirect_function_table;
  const source = x.a64_source();

  // V8 compiles a function at its first call, so each module runs once, in a memory of its own: from
  // an instruction that is no entry it leaves at once. The machine gets the module with its code.
  const env = { memory: new WebAssembly.Memory({ initial: PAGES }), table: new WebAssembly.Table({ initial: 1, element: "anyfunc" }), modules: modulesTable() };
  const maps = new Uint8Array(env.memory.buffer, BLOCK_MAPS, 1024 * 1024);
  const run = (module, map, starts) => {
    const w = starts.findIndex((bits) => bits !== 0xffffffff);
    if (w < 0) return;
    const i = 32 * w + 31 - Math.clz32(~starts[w]);
    if (map) maps[(map - 1) * 1024 + i] = 255; // no block
    new WebAssembly.Instance(module, { env }).exports.f(0, BigInt(4 * i), 1, 0);
  };

  const compile = (page) => {
    const t = performance.now();
    u8.set(page, source);
    const at = x.a64_compile(), made = u8.slice(at, at + MADE);
    const words = new Uint32Array(made.buffer), [, , code, len, , map] = words;
    let module;
    if (len) {
      try {
        module = new WebAssembly.Module(u8.subarray(code, code + len));
        run(module, map, words.subarray(7));
      } catch (e) {
        jit.failed(e, u8.slice(code, code + len));
      }
    }
    if (!module) words[3] = 0;
    return { made, module, ms: performance.now() - t };
  };
  return { x, u8, compile };
}

let one; // the compiler of this thread

/** Compiles for the machine at the other end of the port. An error of it is one of the worker (onerror). */
export function compileFor(port) {
  const answer = async ({ data }) => {
    if (data.cpu) await (one ??= compiler(data.cpu));
    else {
      const made = (await one).compile(data);
      port.postMessage(made, [made.made.buffer]);
    }
  };
  port.onmessage = (e) => { answer(e).catch((error) => { setTimeout(() => { throw error; }); }); };
}

// An answer should be there so many ms after the other thread was done with the page.
const WAY = 0.1;
// Then the machine gives its thread away for a turn of the event loop, because messages come only
// there, and again after this time, so often at most.
const AGAIN = 0.3, TURNS = 30;

/**
 * The imports ahead and ready of the CPU of a machine.
 * @param {WebAssembly.Memory} memory
 * @param {WebAssembly.Module} cpu
 * @param {{postMessage: (message: any, transfer?: any[]) => void, onmessage: any}} port to the other thread
 * @param {ReturnType<typeof jitHost>} jit
 */
export function aheadHost(memory, cpu, port, jit) {
  const u8 = new Uint8Array(memory.buffer), answers = [];
  let open = 0, due = 0, turns = 0;
  let work = 0.5; // ms of the other thread for a page
  port.onmessage = ({ data }) => { answers.push(data); };
  port.unref?.(); // it does not keep Node.js alive
  port.postMessage({ cpu });
  const next = (t) => { due = t + work + WAY; turns = 0; };
  return {
    ahead: (at, len) => {
      const page = u8.slice(at, at + len);
      port.postMessage(page, [page.buffer]);
      if (!open++) next(performance.now());
    },
    ready: (at) => {
      const t = performance.now();
      if (!answers.length) {
        if (t < due || turns === TURNS) return 0;
        due = t + Math.max(AGAIN, work / 2);
        turns++;
        return 2;
      }
      const { made, module, ms } = answers.shift();
      u8.set(made, at);
      jit.module = module;
      work += (ms - work) / 8;
      open--;
      next(t);
      return 1;
    },
  };
}
