// SPDX-License-Identifier: MIT
// Tests of ../src/ahead.rs: another instance of the CPU compiles the pages. AHEAD=<n> runs all other
// tests of this directory with it (a64user.mjs).
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert";
import { test } from "node:test";
import { compiler } from "../../host/ahead.ts";
import { loadCPU, Kernel, runProgram } from "./a64user.mjs";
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

test("a module of another CPU has the rest of a loop from the next page, which is another one here", { skip }, async () => {
  const at = 0x10000000, head = 1000, other = await compiler(module), ran = [];
  for (const by of [1, 1, 2, 3, 1]) {
    // add x0, x0, #1 up to 1023; in the next page add x0, x0, #by twice; subs x3, x3, #1; b.ne head; b .
    const words = new Uint32Array(2048).fill(0x91000400, 0, 1024).fill(0x14000000, 1024);
    words.set([0x91000000 + by * 1024, 0x91000000 + by * 1024, 0xf1000463, 0x54000001 | ((head - 1027) & 0x7ffff) << 5], 1024);
    const cpu = await loadCPU(wasm, 64 << 20, { ahead: 1, other, threshold: 3000 }), k = new Kernel(cpu), t = k.exec(read("prog"), ["prog", "hello"]);
    t.space.map(at, 8192, 5, new Uint8Array(words.buffer));
    k.setReg(t, 0, 0n); k.setReg(t, 3, 30_000n); k.setPc(t, at + 4 * head);
    assert.equal(k.run(t, 10_000, 200), "budget");
    assert.equal(k.reg(t, 0), 30_000n * BigInt(1024 - head + 2 * by));
    ran.push({ by, own: cpu.x.a64_jit_stat(12), all: cpu.x.a64_jit_stat(13) });
  }
  assert(ran[1].all > 0, JSON.stringify(ran));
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
