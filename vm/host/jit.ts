// SPDX-License-Identifier: MIT
// The import `jit` of the CPU (cpu/include/a64_cpu.h): makes the modules of the JIT.

// (module
//   (type $module (func (param i32 i64 i32 i32 i32) (result i32)))
//   (table (export "modules") 4096 4096 (ref $module) (ref.func $none))
//   (func $none (type $module) unreachable))
// A module of the JIT calls the next one through this table. All of its entries are
// functions of that type and its size is fixed, so the engine checks neither at a call.
// JavaScript cannot make such a table itself.
const TABLE = new Uint8Array([
  0, 0x61, 0x73, 0x6d, 1, 0, 0, 0,
  1, 10, 1, 0x60, 5, 0x7f, 0x7e, 0x7f, 0x7f, 0x7f, 1, 0x7f,
  3, 2, 1, 0,
  4, 13, 1, 0x40, 0, 0x64, 0, 1, 0x80, 0x20, 0x80, 0x20, 0xd2, 0, 0x0b,
  7, 11, 1, 7, 0x6d, 0x6f, 0x64, 0x75, 0x6c, 0x65, 0x73, 1, 0,
  10, 5, 1, 3, 0, 0, 0x0b,
]);
const SLOT_BASE = 4096, PROBE_SLOT = 4095;
export const modulesTable = () => new WebAssembly.Instance(new WebAssembly.Module(TABLE)).exports.modules as WebAssembly.Table;

/**
 * May a module make a tail call into another one? Safari 27.0 to 27.2 on an iPhone or an iPad ends the page
 * at one (https://bugs.webkit.org/show_bug.cgi?id=325447), and a test for it would do the same: only the
 * version tells. An iPad says that it is a Mac, and a worker cannot ask for more, so Macs count too. The
 * other browsers of iOS have the same engine, and some tell the version of iOS.
 */
export function tailCalls(agent = globalThis.navigator?.userAgent ?? ""): boolean {
  if (!agent.includes("AppleWebKit/") || /Chrom(e|ium)\//.test(agent)) return true;
  return [...agent.matchAll(/\b(?:Version\/|OS )(\d+)[._](\d+)/g)].some(([, major, minor]) => Number(major) * 100 + Number(minor) >= 2703);
}

// Without modules every program still runs, 10 times slower: say it once.
let warned = false;
function warn(e: unknown) {
  if (!warned) console.warn("vm: a module of the JIT failed:", e);
  warned = true;
}

/**
 * @param onError a module that could not be made
 */
export function jitHost(memory: WebAssembly.Memory, onError: (error: unknown, code: Uint8Array) => void = warn) {
  const u8 = new Uint8Array(memory.buffer);
  const made = tailCalls() ? 1 : 3;
  // the bytes of a module must not be shared
  const shared = !(memory.buffer instanceof ArrayBuffer);
  let many: { module: WebAssembly.Module; exports: WebAssembly.Exports } | undefined;
  const host = {
    modules: 0, bytes: 0,
    failed: onError,
    /** what jit() takes for code 0 (ahead.ts) */
    module: undefined as WebAssembly.Module | undefined,
    /** the table of the CPU, set before a64_init() */
    table: undefined as unknown as WebAssembly.Table,
    jit: (code: number, len: number, slot: number): number => {
      try {
        if (code === 1) {
          // function `len` of the module of many pages that came last (join.ts)
          if (many?.module !== host.module) many = { module: host.module!, exports: new WebAssembly.Instance(host.module!, { env }).exports };
          const f = many!.exports[len];
          host.table.set(slot, f);
          env.modules.set(slot - SLOT_BASE, f);
          return made;
        }
        const module = code ? new WebAssembly.Module(shared ? u8.slice(code, code + len) : u8.subarray(code, code + len)) : host.module!;
        const { exports: { f } } = new WebAssembly.Instance(module, { env });
        if (slot >= host.table.length) host.table.grow(slot + 1024 - host.table.length);
        host.table.set(slot, f);
        env.modules.set(slot - SLOT_BASE, f);
        host.modules++; host.bytes += len;
        return made;
      }
      catch (e) {
        // the last slot is for the modules that ask what the browser has (init() in cpu/src/jit.rs)
        if (slot < SLOT_BASE + PROBE_SLOT) onError(e, u8.slice(code, code + len));
        return 0;
      }
    },
  };
  const env = {
    memory,
    get table() { return host.table; },
    modules: modulesTable(),
  };
  return host;
}
