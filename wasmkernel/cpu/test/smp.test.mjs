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
import { loadCPU, Kernel, runProgram } from "./a64user.mjs";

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
