// SPDX-License-Identifier: MIT
// Tests of ../src/ahead.rs: another instance of the CPU compiles the pages. AHEAD=<n> runs all other
// tests of this directory with it (a64user.mjs).
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert";
import { test } from "node:test";
import { compiler } from "../../host/ahead.ts";
import { loadCPU, Kernel, runProgram, PTE, REGS } from "./a64user.mjs";
import { data, workloads } from "./workloads.mjs";

const dir = import.meta.dirname;
const wasm = process.env.A64_WASM || path.join(dir, "../../dist/a64-cpu.wasm");
// several CPUs share their modules and compile them themselves
const module = new WebAssembly.Module(fs.readFileSync(wasm)), skip = WebAssembly.Module.customSections(module, "cpus").length > 0;
const read = (name) => new Uint8Array(fs.readFileSync(path.join(dir, "bin", name)));

async function boot(opts) {
  const cpu = await loadCPU(wasm, 256 << 20, { ahead: 0, ...opts });
  const k = new Kernel(cpu);
  k.files.set("/bin/busybox", read("busybox"));
  return { cpu, run: (prog, argv, stdin) => { const r = runProgram(k, read(prog), prog === "busybox" ? argv : [prog, ...argv], { stdin }); return `${r.r} ${r.status} ${r.out}`; } };
}
// the bytes of the module of the page in SOURCE, and what the CPU has to know of it
const compile = (x, u8) => {
  const w = new Uint32Array(u8.buffer, x.a64_compile() + 8, 37);
  return { code: Buffer.from(u8.slice(w[0], w[0] + w[1])).toString("base64"), made: [...w] };
};

test("the other instance makes the module that the CPU would make itself", { skip }, async () => {
  for (const name of ["shloop", "awk", "fp", "neon"]) {
    const [prog, argv, size] = workloads[name];
    let pages = 0;
    const onPage = (cpu, other, page) => {
      pages++;
      other.u8.set(page, other.x.a64_source());
      assert.deepEqual(compile(other.x, other.u8), compile(cpu.x, cpu.u8), `${name}, page ${pages}`);
    };
    const { cpu, run } = await boot({ ahead: 1, threshold: 20000, onPage });
    const out = run(prog, argv, size && data(size));
    assert.equal(out, (await boot()).run(prog, argv, size && data(size)));
    assert(cpu.modules >= 2 && cpu.modules <= pages, `${pages} pages, ${cpu.modules} modules`);
  }
});

test("a module that comes late: the code of its page may have changed", { skip }, async () => {
  const want = {};
  for (const ahead of [0, 1, 2, 7, 40]) {
    for (const argv of [["code"], ["stale", "0"], ["stale", "2"], ["stale", "5"], ["gens"], ["leaf"]]) {
      const out = (await boot({ ahead, threshold: 200 })).run("prog", argv);
      assert.equal(out, want[argv] ??= out, `${argv}, a module at the question ${ahead}`);
    }
  }
});

test("a CPU gets the modules of the programs that ran on another one", { skip }, async () => {
  for (const name of ["shloop", "awk", "fp", "neon"]) {
    const [prog, argv, size] = workloads[name], other = await compiler(module), ran = [];
    for (let i = 0; i < 2; i++) {
      const { cpu, run } = await boot({ ahead: 1, other, threshold: 20000 });
      ran.push({ out: run(prog, argv, size && data(size)), own: cpu.x.a64_jit_stat(12), all: cpu.x.a64_jit_stat(13), unusable: cpu.x.a64_jit_stat(15) });
    }
    assert.equal(ran[1].out, ran[0].out);
    assert(ran[0].own && ran[1].all > ran[1].own && !ran[1].unusable, `${name}: ${JSON.stringify(ran)}`);
  }
});

test("a page with a new entry gets a module that has it", { skip }, async () => {
  const pages = [], other = await compiler(module), [prog, argv] = workloads.shloop;
  (await boot({ ahead: 1, threshold: 20000, onPage: (cpu, by, page) => pages.push(page.slice()) })).run(prog, argv);
  // where a page has its bits (struct Source), and an answer the entries of the module (struct Answer)
  const RAN = 4 + 1024, MARKS = RAN + 32, bit = (words, i) => words[i >> 5] >>> (i & 31) & 1;
  const ask = (page) => new Uint32Array(other.machine().get(page).made.buffer).slice(7, 7 + 32);
  const page = pages[0], words = new Uint32Array(page.buffer), starts = ask(page);
  const i = Array.from({ length: 1024 }, (_, i) => i).find((i) => bit(words.subarray(RAN), i) && !bit(starts, i));
  words[MARKS + (i >> 5)] |= 1 << (i & 31);
  assert(bit(ask(page), i), `no entry at ${i}`);
});

test("a module of another CPU: the code of its page may have changed", { skip }, async () => {
  const want = {};
  for (const ahead of [1, 2, 7, 40]) {
    // one instance for all programs, which have pages in common
    const other = await compiler(module);
    for (let i = 0; i < 2; i++) {
      for (const argv of [["code"], ["stale", "0"], ["stale", "2"], ["stale", "5"], ["gens"], ["leaf"]]) {
        const out = (await boot({ ahead, other, threshold: 200 })).run("prog", argv);
        want[argv] ??= (await boot()).run("prog", argv);
        assert.equal(out, want[argv], `${argv}, a module at the question ${ahead}, CPU ${i}`);
      }
    }
  }
});

test("the CPU compiles a page itself when no module comes", { skip }, async () => {
  let ms = 0;
  const [prog, argv] = workloads.shloop;
  const { cpu, run } = await boot({ ahead: Infinity, now: () => ms += 0.01 });
  const local = await boot({ now: () => 0 });
  const want = local.run(prog, argv);
  assert.equal(run(prog, argv), want);
  assert(cpu.modules > 8, `${cpu.modules} modules`);
  // the other thread is gone
  cpu.x.a64_ahead(0);
  const before = cpu.modules;
  assert.equal(run("prog", ["fploop", "2000000"]), local.run("prog", ["fploop", "2000000"]));
  assert(cpu.modules > before, `${cpu.modules} modules`);
});

test("the first call of a joined page runs nothing of it, also with more blocks than a map has", { skip }, async () => {
  const cpu = await loadCPU(wasm, 64 << 20, { ahead: 1, join: 50, threshold: 3000 }), { u32, dv, x } = cpu;
  // at first the levels of the page table for 0x400000 to 0x5fffff, then pages at these addresses
  const [root, a, b, c, regs, code, loop] = Array.from({ length: 7 }, (_, i) => cpu.end + 4096 * i);
  [u32[root >> 2], u32[a >> 2], u32[(b >> 2) + 4]] = [a | PTE.P, b | PTE.P, c | PTE.P];
  const RX = PTE.P | PTE.X | PTE.A;
  [u32[c >> 2], u32[(c >> 2) + 2]] = [code | RX, loop | RX];
  // 341 functions: mrs x0, cntvct_el0 (a call of the CPU, which a new instance of it has not); nop; ret
  for (let i = 0; i < 341; i++) u32.set([0xd53be040, 0xd503201f, 0xd65f03c0], (code >> 2) + 3 * i);
  // all: mov x1, x19; mov x2, #341; next: blr x1; add x1, x1, #12; sub x2, x2, #1; cbnz x2, next; b all
  u32.set([0xaa1303e1, 0xd2802aa2, 0xd63f0020, 0x91003021, 0xd1000442, 0xb5ffffa2, 0x17fffffa], loop >> 2);
  x.a64_code_changed(cpu.end, loop + 4096);
  x.a64_set_space(root, 1);
  dv.setBigUint64(regs + 19 * 8, 0x400000n, true);
  dv.setBigUint64(regs + REGS.pc, 0x401000n, true);
  // (the harness makes the first call of each function)
  for (let i = 0; i < 200; i++) assert.equal(x.a64_run(regs, 20000, 0), 0);
  assert(x.a64_jit_stat(30) > 0);
});

test("the pages in which enough instructions ran are joined, whatever fits to the budget", { skip }, async () => {
  const cpu = await loadCPU(wasm, 64 << 20, { ahead: 1, join: 1000, threshold: 3000 }), { u32, dv, x } = cpu;
  const [root, a, b, c, regs, start, loop, ...leaves] = Array.from({ length: 15 }, (_, i) => cpu.end + 4096 * i);
  [u32[root >> 2], u32[a >> 2], u32[(b >> 2) + 4]] = [a | PTE.P, b | PTE.P, c | PTE.P];
  [start, loop, ...leaves].forEach((page, i) => { u32[(c >> 2) + 2 * i] = page | PTE.P | PTE.X | PTE.A; });
  const set = (reg, value) => dv.setBigUint64(regs + reg * 8, BigInt(value), true);
  // 0x400000, a loop that ends after 20000 turns: sub x2, x2, #1; cbnz x2, 0x400000; ret x20
  u32.set([0xd1000442, 0xb5ffffe2, 0xd65f0280], start >> 2);
  // 0x401000: add x1, x1, #1 (31 times), blr x21 to x28, b 0x401000
  u32.set([...Array(31).fill(0x91000421), ...leaves.map((_, i) => 0xd63f0000 | 21 + i << 5), 0x17ffffd9], loop >> 2);
  // each of the others: mov x4, #33; loop: sub x4, x4, #1; cbnz x4, loop; ret
  leaves.forEach((page, i) => { u32.set([0xd2800424, 0xd1000484, 0xb5ffffe4, 0xd65f03c0], page >> 2); set(21 + i, 0x402000 + 4096 * i); });
  x.a64_code_changed(cpu.end, leaves.at(-1) + 4096);
  x.a64_set_space(root, 1);
  set(2, 20000);
  set(20, 0x401000);
  set(REGS.pc / 8, 0x400000);
  // (584 instructions for each turn of the loop)
  const go = (n) => { for (const end = cpu.icount + n; cpu.icount < end;) assert.equal(x.a64_run(regs, 584 * 171, 0), 0); };
  go(3_000_000);
  assert.deepEqual([cpu.modules, x.a64_jit_stat(30)], [10, 0]);
  go(80_000_000);
  // all but the page of the start
  assert.deepEqual([x.a64_jit_stat(30), x.a64_jit_stat(31)], [1, 9]);
});
