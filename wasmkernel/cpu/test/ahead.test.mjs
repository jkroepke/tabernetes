// SPDX-License-Identifier: MIT
// Tests of ../src/ahead.rs: another instance of the CPU compiles the pages. AHEAD=<n> runs all other
// tests of this directory with it (a64user.mjs).
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert";
import { test } from "node:test";
import { loadCPU, Kernel, runProgram } from "./a64user.mjs";
import { data, workloads } from "./workloads.mjs";

const dir = import.meta.dirname;
const wasm = process.env.A64_WASM || path.join(dir, "../../dist/a64-cpu.wasm");
// several CPUs share their modules and compile them themselves
const skip = WebAssembly.Module.customSections(new WebAssembly.Module(fs.readFileSync(wasm)), "cpus").length > 0;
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
    const onPage = (cpu, other) => {
      pages++;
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
