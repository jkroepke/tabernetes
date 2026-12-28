// SPDX-License-Identifier: MIT
// In a machine with several CPUs, one of them compiles a page and the others take its module
// (../src/share.rs). V8 finds the code of a module again by its bytes, so they must be the same
// ones on every CPU: what lies in the memory of one CPU goes through Jit::own (../src/jit.rs).
// Without that everything runs, but each CPU compiles the page again, and nobody sees it.
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { encode, generate, runOurs } from "./difftest.mjs";
import { CPU_END, EV, PTE, REGS, loadCPU, Kernel, runProgram } from "./a64user.mjs";

const wasm = process.env.A64_WASM || path.join(import.meta.dirname, "../../dist/a64-cpu.wasm");
const module = new WebAssembly.Module(fs.readFileSync(wasm));
const [own] = WebAssembly.Module.customSections(module, "cpus"), cpus = own ? new Uint32Array(own, 0, 1)[0] : 1;

test("every CPU of a node makes the same modules", { skip: cpus < 2 && "this is the CPU of a pod" }, async () => {
  const input = encode(generate(3, 1)), all = [];
  for (let cpu = 0; cpu < cpus; cpu++) {
    const modules = [];
    await runOurs(input, [], wasm, { cpu, forceJit: true, now: () => 0, onModule: (bytes) => modules.push(createHash("sha256").update(bytes).digest("hex")) });
    all.push(modules);
  }
  assert(all[0].length > 900, `${all[0].length} modules`);
  for (const modules of all) assert.deepEqual(modules, all[0]);
});

// what a module compares with then lies in the memory of its CPU
test("every CPU of a node flushes to zero", { skip: cpus < 2 && "this is the CPU of a pod" }, async () => {
  const flush = new Uint8Array(fs.readFileSync(path.join(import.meta.dirname, "bin/flush")));
  const run = async (opts) => runProgram(new Kernel(await loadCPU(wasm, 64 << 20, opts)), flush, ["flush"]).out;
  const soft = await run({ jit: false });
  for (let cpu = 0; cpu < cpus; cpu++) assert.equal(await run({ cpu }), soft, `CPU ${cpu}`);
});

// Which asids have a TLB on a CPU decides who gets a flush. 0 counts, too: a CPU once began with it
// and told nobody
test("a flush of one CPU reaches the others, for every asid", { skip: cpus < 2 && "this is the CPU of a pod" }, async () => {
  const cpu = await WebAssembly.compile(new Uint8Array(own, 4));
  for (const asid of [0, 1, 65535]) {
    const at = (mib) => mib << 20, pages = at(256) >>> 16;
    const memory = new WebAssembly.Memory({ initial: pages, maximum: pages, shared: true }), dv = new DataView(memory.buffer);
    const all = [];
    for (const n of [0, 1]) {
      const { exports: x } = await WebAssembly.instantiate(cpu, { env: { memory, base: n * CPU_END }, cpu: { now: () => 0, nap() {}, jit: () => 0 } });
      x.a64_tables(at(128 + 32 * n));
      x.a64_shared(at(192));
      x.a64_init();
      all.push(x);
    }
    const [one, other] = all, set = (a, v) => dv.setBigUint64(a, BigInt(v), true);
    const pgd = at(64), last = pgd + 0x3000, code = at(80), before = code + 0x1000, after = code + 0x2000, regs = at(96);
    const va = 0x400000, data = va + 0x1000;
    set(pgd, pgd + 0x1000 | PTE.P);
    set(pgd + 0x1000, pgd + 0x2000 | PTE.P);
    set(pgd + 0x2000 + (va >>> 21) * 8, last | PTE.P);
    set(last, code | PTE.P | PTE.X);
    set(last + 8, before | PTE.P);
    dv.setUint32(code, 0xf9400020, true); // ldr x0, [x1]
    set(before, 1);
    set(after, 2);
    for (const x of all) x.a64_set_space(pgd, asid);
    const load = () => {
      set(regs + 8, data);
      set(regs + REGS.pc, va);
      assert.equal(other.a64_run(regs, 1, 1), EV.STEP);
      return dv.getBigUint64(regs, true);
    };
    const flushes = { a64_flush_range: [asid, BigInt(data), BigInt(data + 4096)], a64_flush_asid: [asid] };
    for (const [flush, args] of Object.entries(flushes)) {
      set(last + 8, before | PTE.P);
      one.a64_flush_all();
      assert.equal(load(), 1n);
      set(last + 8, after | PTE.P);
      one[flush](...args);
      assert.equal(load(), 2n, `${flush}, asid ${asid}`);
    }
  }
});
