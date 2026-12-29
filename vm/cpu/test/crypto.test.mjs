// SPDX-License-Identifier: MIT
// The code for PMULL is long, and a bail makes all products that no register has yet: a module gets larger than
// the place where the CPU writes it (../src/jit_crypto.rs). Then the page stays with the interpreter.
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert";
import { test } from "node:test";
import { EV, Kernel, loadCPU } from "./a64user.mjs";

const wasm = process.env.A64_WASM || path.join(import.meta.dirname, "../../dist/a64-cpu.wasm");
const CODE = 0x100000, DATA = 0x8000000, BEHIND = 8 << 20;
const pmull = (d, n, m) => 0x0ee0e000 + m * 2 ** 16 + n * 32 + d, eor = (d, n, m) => 0x6e201c00 + m * 2 ** 16 + n * 32 + d, movi = (d) => 0x4f00e400 + d;
const load = (d, n, at) => 0x3dc00000 + at * 2 ** 10 + n * 32 + d, list = (n, f) => Array.from({ length: n }, (_, i) => f(i));

for (const loads of [0, 60, 200]) test(`a page of products with ${loads} loads between them: nothing is written behind the CPU`, async () => {
  const block = [...list(11, (i) => pmull(i, 20 + i, 19)), ...list(loads, (i) => (i % 24 === 23 ? pmull(12, 20, 21) : load(13, i % 8, i))), ...list(10, (i) => eor(0, 0, i + 1)), ...list(14, movi)];
  const words = Uint32Array.from([...list(1023, (i) => block[i % block.length]), 0xd4000001]);
  const cpu = await loadCPU(wasm, 64 << 20, { forceJit: true, ahead: 0 }), kernel = new Kernel(cpu);
  kernel.next = cpu.end + BEHIND;
  const task = kernel.exec(new Uint8Array(fs.readFileSync(path.join(import.meta.dirname, "bin/prog"))), ["prog", "hello"]);
  task.space.map(CODE, words.byteLength, 5, new Uint8Array(words.buffer));
  task.space.map(DATA, 1 << 16, 3);
  for (let i = 0; i < 31; i++) kernel.setReg(task, i, DATA + 256 * i);
  kernel.setPc(task, CODE);
  cpu.x.a64_set_space(task.space.pgd, task.space.asid);
  let event = EV.BUDGET;
  while (event === EV.BUDGET || event === EV.FAULT && task.space.fault(Number(cpu.dv.getBigUint64(cpu.info + 8, true)), cpu.dv.getUint32(cpu.info + 4, true))) event = cpu.x.a64_run(task.regs, 1e6, 0);
  assert.equal(event, EV.SYSCALL);
  assert.equal(kernel.pc(task), CODE + words.byteLength);
  assert.equal(cpu.u8.subarray(cpu.end, cpu.end + BEHIND).findIndex((b) => b), -1);
});
