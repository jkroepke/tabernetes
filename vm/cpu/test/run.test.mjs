// SPDX-License-Identifier: MIT
// Tests of the AArch64 CPU with a tiny kernel in JavaScript: node --test test/
// Needs ../dist/a64-cpu.wasm (../build.sh) and test/bin (test/build.sh).
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { loadCPU, Kernel, runProgram, EV, REGS } from "./a64user.mjs";
import { tailCalls } from "../../host/jit.ts";

const dir = import.meta.dirname;
const wasm = process.env.A64_WASM || path.join(dir, "../../dist/a64-cpu.wasm");
const elf = new Uint8Array(fs.readFileSync(path.join(dir, "bin/prog")));
const busybox = new Uint8Array(fs.readFileSync(process.env.BUSYBOX || path.join(dir, "bin/busybox")));
const boot = async (opts) => { const cpu = await loadCPU(wasm, 128 << 20, opts); return { cpu, k: new Kernel(cpu) }; };
const h = (v) => BigInt.asUintN(64, BigInt(v)).toString(16).padStart(16, "0");

test("system calls, demand paging, brk", async () => {
  const { k } = await boot();
  const r = runProgram(k, elf, ["prog", "hello"]);
  assert.equal(r.r, "exit"); assert.equal(r.status, 0);
  assert.equal(r.out, `hello from user mode\npid=${h(100)}\nbrk=${h(1)}\nsum=${h(0x7f80)}\n`);
  assert(k.stats.faults >= 256);
});

test("precise faults, undefined instructions, alignment", async () => {
  const { k, cpu } = await boot();
  const seen = [];
  const task = k.exec(elf, ["prog", "fault"]);
  const x = (n) => k.reg(task, n);
  k.out = "";
  k.onSignal = (t, sig, addr) => {
    seen.push({ sig, addr, pc: k.pc(t), access: cpu.dv.getUint32(cpu.info + 4, true), insn: cpu.dv.getUint32(cpu.info + 16, true),
      x1: x(1), x2: x(2), x3: x(3), x30: x(30), lo: x(9), hi: x(10), ro: x(11), cross: k.copyIn(t.space, Number(x(10)) - 8, 8).join() });
    k.setPc(t, x(19));
    return true;
  };
  assert.equal(k.run(task), "exit");
  assert.equal(k.out, `ran=${h(0)}\nlo=${h(1)}\nfaults done\n`);
  const { lo, hi, ro } = seen[0];
  const want = [
    { sig: 11, addr: 0x10, access: 0 },
    { sig: 11, addr: Number(ro) + 8, access: 1 },
    { sig: 11, addr: Number(hi), access: 0, x1: hi - 8n, x2: 2n, x3: 3n },
    { sig: 11, addr: Number(lo) - 8, access: 1, x1: lo, x2: 5n },
    { sig: 11, addr: Number(hi), access: 1, cross: "0,0,0,0,0,0,0,0" },
    { sig: 4, insn: 0 },
    { sig: 5, insn: 0xd42000a0 },
    { sig: 7, addr: Number(lo) + 1 },
    { sig: 11, addr: 0x4000, access: 2, pc: 0x4000 },
    { sig: 7 },
    { sig: 11, addr: Number(hi), access: 0, x1: hi - 16n },
    { sig: 11, addr: Number(ro), access: 1 },
    { sig: 4 }, { sig: 4 },
    { sig: 11, addr: Number(hi), access: 1 },
    { sig: 11, addr: Number(hi), access: 0 },
    { sig: 7, addr: Number(lo) + 1 },
  ];
  assert.equal(seen.length, want.length);
  want.forEach((w, i) => { for (const key in w) assert.equal(seen[i][key], w[key], `fault ${i}: ${key}`); });
  assert.equal(seen[9].addr, seen[9].pc); assert.equal(seen[9].pc & 3, 2);
});

test("words that are no instruction", async () => {
  for (const opts of [{ jit: false }, { forceJit: true }]) {
    const { k, cpu } = await boot(opts);
    const seen = [];
    const task = k.exec(elf, ["prog", "undef"]);
    k.out = "";
    k.onSignal = (t, sig) => { seen.push(sig + " " + cpu.dv.getUint32(cpu.info + 16, true).toString(16)); k.setPc(t, k.reg(t, 19)); return true; };
    assert.equal(k.run(task), "exit");
    assert.deepEqual(seen, ["4900058e", "c9749867", "95685f4", "c9653a22", "f9e05b4", "2f950755", "4fca0662", "6fc40690", "5f947480", "7f8c6717", "5fdd0675", "7fda0740",
      "5e4b02b4", "5e8a003c", "5ed90334", "d52b7435", "d50330ff", "d50331ff", "d50334ff"].map((w) => "4 " + w), JSON.stringify(opts));
    assert.equal(k.out, `ran=${h(1)}\n`, JSON.stringify(opts));
  }
});

test("a tag in the top byte of a pointer: branches and exclusives", async () => {
  for (const opts of [{ jit: false }, { forceJit: true }, { threshold: 20 }]) {
    const { k } = await boot(opts);
    const r = runProgram(k, elf, ["prog", "tag"]);
    assert.equal(r.r, "exit", r.killed);
    assert.equal(r.out, `tag=${h(3000 * 21)}\nfailed=${h(0)}\ncell=${h(6000)}\n`, JSON.stringify(opts));
  }
});

test("jumps to addresses that are none, and exclusives that are not aligned, in compiled code", async () => {
  const out = [];
  for (const opts of [{ jit: false }, { forceJit: true }, { threshold: 20 }]) {
    const { k } = await boot(opts);
    let signals = 0;
    k.onSignal = (t) => { signals++; k.setPc(t, k.reg(t, 30)); return true; };
    const r = runProgram(k, elf, ["prog", "wild"]);
    assert.equal(r.r, "exit", r.killed);
    out.push(r.out);
    assert.equal(r.out.split("\n")[0], `wild=${h(signals)}`, JSON.stringify(opts));
  }
  assert.equal(out[1], out[0]); assert.equal(out[2], out[0]);
});

test("exclusives and atomics", async () => {
  for (const opts of [{ jit: false }, { forceJit: true }, { threshold: 20 }]) {
    const { k } = await boot(opts);
    const r = runProgram(k, elf, ["prog", "atomic"]);
    assert.equal(r.out, `ldxr=${h(0xbbd)}\nretries=${h(0)}\nstxr=${h(1)}\nclrex=${h(1)}\nldadd=${h(0xb31cb4fe)}\ncas=${h(0x2dde7d)}\ncasfail=${h(0x12d15)}\nsmax=${h(0x12d15)}\ncasp=${h(0x3fc)}\nstlr=${h(3000)}\n`, JSON.stringify(opts));
  }
});

test("code that changes: IC IVAU and a new mapping", async () => {
  const { k } = await boot();
  const r = runProgram(k, elf, ["prog", "code"]);
  assert.equal(r.out, [1, 2, 3, 4].map((n, i) => `${"abcd"[i]}=${h(n * 300000)}\n`).join(""));
});

test("CRC32, and AdvSIMD that a module leaves to the code of the interpreter", async () => {
  const out = [];
  for (const opts of [{ jit: false }, { forceJit: true }, { threshold: 20 }]) {
    const { k } = await boot(opts);
    out.push(runProgram(k, elf, ["prog", "helper"]).out);
  }
  assert.match(out[0], /^bad=0{16}\nhelper=[0-9a-f]{16}\n$/);
  assert.equal(out[1], out[0]); assert.equal(out[2], out[0]);
});

test("accesses that the JIT checks as a group, across the end of a page", async () => {
  const out = [];
  for (const opts of [{ jit: false }, { forceJit: true }, { threshold: 20 }]) {
    const { k } = await boot(opts);
    out.push(runProgram(k, elf, ["prog", "group"]).out);
  }
  assert.match(out[0], /^bad=0{16}\ngroup=[0-9a-f]{16}\n$/);
  assert.equal(out[1], out[0]); assert.equal(out[2], out[0]);
});

test("a call back to a function that the one before it falls into, when modules do not call each other", async () => {
  // f: cbz x5, g; add x0, x0, #1; g: 20 times add x1, x1, #1; ret; the program: add x2, x2, #1; bl g; add x3, x3, #1; b .
  const at = 0x10000000, words = new Uint32Array(1024);
  words.set([0xb4000045, 0x91000400, ...new Array(20).fill(0x91000421), 0xd65f03c0, 0x91000442, 0x97ffffea, 0x91000463, 0x14000000]);
  for (const [opts, config] of [[{ jit: false }, []], [{ forceJit: true }, []], [{ forceJit: true }, [[3, 0]]], [{ forceJit: true }, [[3, 0], [5, 0]]]]) {
    const { k, cpu } = await boot(opts), t = k.exec(elf, ["prog", "hello"]);
    for (const [key, value] of config) cpu.x.a64_jit_config(key, value);
    t.space.map(at, 4096, 5, new Uint8Array(words.buffer));
    for (let i = 0; i < 6; i++) k.setReg(t, i, 0n);
    k.setPc(t, at + 23 * 4);
    assert.equal(k.run(t, 1000, 3), "budget", t.killed);
    assert.deepEqual([0, 1, 2, 3].map((i) => k.regN(t, i)), [0, 20, 1, 1], JSON.stringify(config));
  }
});

test("small functions that are compiled in the place of their call", async () => {
  const out = [];
  for (const opts of [{ jit: false }, { forceJit: true }, { threshold: 20 }]) {
    const { k, cpu } = await boot(opts);
    out.push(runProgram(k, elf, ["prog", "leaf"]).out);
    assert.equal(cpu.x.a64_jit_stat(17), 0, "pages that were compiled again without registers in locals");
    if (opts.threshold) assert(cpu.x.a64_jit_stat(10) >= 8, `${cpu.x.a64_jit_stat(10)} calls compiled as their target`);
  }
  assert.match(out[0], /^leaf=[0-9a-f]{16}\n$/);
  assert.equal(out[1], out[0]); assert.equal(out[2], out[0]);
});

test("a small function in the place of its call that the program replaces", async () => {
  // 0: written and IC IVAU, 2: a new mapping, 3: both; the two functions had the same number in the JIT until v3.0.
  // 1 and 4: two functions with other numbers, written and with a new mapping.
  // 5: a function of three instructions that is called through BL, and one that had its number.
  for (const mode of [0, 1, 2, 3, 4, 5]) {
    const [a, b] = mode === 0 || mode === 2 || mode === 3 ? [4449n, 13378n] : [128n, 26491n];
    const want = `first=${h(b << 48n | b << 32n | b << 16n | b)}\nstale=${h(3000n * (a + b))}\n`;
    for (const opts of [{ jit: false }, { forceJit: true }, { threshold: 20 }]) {
      const { k, cpu } = await boot(opts);
      assert.equal(runProgram(k, elf, ["prog", "stale", String(mode)]).out, want, `mode ${mode}, ${JSON.stringify(opts)}`);
      if (opts.threshold) assert(cpu.x.a64_jit_stat(10) >= 1, `${cpu.x.a64_jit_stat(10)} calls compiled as their target`);
    }
  }
});

test("the cells of the JIT start again after 65535 states, and the modules still find their blocks", async () => {
  const out = [];
  for (const opts of [{ jit: false }, { forceJit: true }, { threshold: 20 }]) {
    const { k, cpu } = await boot(opts);
    out.push(runProgram(k, elf, ["prog", "gens"]).out);
    if (opts.threshold) assert(cpu.modules >= 2, `${cpu.modules} modules`);
  }
  assert.match(out[0], /^gens=[0-9a-f]{16}\n$/);
  assert.equal(out[1], out[0]); assert.equal(out[2], out[0]);
});

test("the flags that the kernel sees at a fault in a module", async () => {
  const LDR = 0xf8656822;  // ldr x2, [x1, x5]
  for (const live of [1, 0]) {
    const runs = [];
    for (const opts of [{ jit: false }, { threshold: 20 }]) {
      const { k, cpu } = await boot(opts);
      const task = k.exec(elf, ["prog", "flags", String(live)]), space = task.space, fault = space.fault.bind(space), seen = [];
      let inside = false;
      space.fault = (va, access) => {
        if (!inside) {
          inside = true;
          const insn = k.copyIn(space, k.pc(task), 4);
          if (insn && new DataView(insn.buffer).getUint32(0, true) === LDR) seen.push(cpu.dv.getUint32(task.regs + REGS.pstate, true) >>> 28);
          inside = false;
        }
        return fault(va, access);
      };
      k.out = "";
      assert.equal(k.run(task), "exit");
      // the page was missing once, and with the JIT the module ran the loop and left it there
      assert.equal(seen.length, 1);
      if (opts.threshold) assert(cpu.x.a64_jit_stat(3) >= 1 && cpu.x.a64_jit_stat(4) >= 1, `${cpu.x.a64_jit_stat(3)} calls, ${cpu.x.a64_jit_stat(4)} bails`);
      runs.push({ out: k.out, nzcv: seen[0] });
    }
    assert.equal(runs[0].out, `flags=${h(3001 * 7 + (live ? 7096 : 0))}\n`);
    assert.equal(runs[1].out, runs[0].out);
    assert.equal(runs[0].nzcv, 6);  // cmp x6, x6: Z and C
    // flags that the module writes again before anything reads them are not stored before the load
    if (live) assert.equal(runs[1].nzcv, 6);
  }
});

test("a module that leaves the middle of a block to the interpreter is entered again at the next entry", async () => {
  const out = [];
  for (const opts of [{ jit: false }, { threshold: 20 }]) {
    const { k, cpu } = await boot(opts);
    out.push(runProgram(k, elf, ["prog", "bails"]).out);
    // one call and one bail per round of the loop
    if (opts.threshold) assert(cpu.x.a64_jit_stat(3) >= 4900 && cpu.x.a64_jit_stat(4) >= 4900, `${cpu.x.a64_jit_stat(3)} calls, ${cpu.x.a64_jit_stat(4)} bails`);
  }
  assert.match(out[0], /^bails=[0-9a-f]{16}\n$/);
  assert.equal(out[1], out[0]);
});

test("the high half of a product of 64 by 64 bits", async () => {
  const signed = (v) => BigInt.asIntN(64, v), u64 = (v) => BigInt.asUintN(64, v);
  const edges = [0n, 1n, 2n, 0x7fffffffn, 0xffffffffn, 0x100000000n, 0x7fffffffffffffffn, 0x8000000000000000n, 0x8000000000000001n, 0xffffffff00000000n, 0xfffffffffffffffen, 0xffffffffffffffffn];
  for (const opts of [{ jit: false }, { forceJit: true }]) {
    const { k, cpu } = await boot(opts), task = k.exec(elf, ["prog", "hello"]), CODE = 0x10000000;
    for (let seed = 1n, round = 0; round < 300; round++) {
      const random = (n) => { seed = u64(seed * 6364136223846793005n + 1442695040888963407n); return Number((seed >> 33n) % BigInt(n)); };
      // x0 to x15 and xzr: edges and any numbers, and then what comes out. (A short program: a zero makes more of them.)
      const x = Array.from({ length: 16 }, () => (random(2) ? edges[random(12)] : seed ^ seed >> 32n)), first = [...x], code = new Uint32Array(25);
      for (let i = 0; i < 24; i++) {
        const [d, n, m] = [0, 0, 0].map(() => (random(24) ? random(16) : 31)), a = x[n] ?? 0n, b = x[m] ?? 0n, kind = random(4);
        const [insn, v] = [[0x9bc07c00, (a * b) >> 64n], [0x9b407c00, (signed(a) * signed(b)) >> 64n], [0x9b007c00, a * b], [0xca000000, a ^ b]][kind]; // UMULH, SMULH, MUL, EOR
        code[i] = insn | (m << 16) | (n << 5) | d;
        if (d < 16) x[d] = u64(v);
      }
      code[24] = 0xd4000001; // SVC
      task.space.map(CODE, 4096, 5, new Uint8Array(code.buffer));
      cpu.x.a64_set_space(task.space.pgd, task.space.asid);
      first.forEach((v, i) => k.setReg(task, i, v));
      k.setPc(task, CODE);
      let ev;
      while ((ev = cpu.x.a64_run(task.regs, 1e6, 0)) === EV.FAULT) assert(task.space.fault(CODE, 2));
      assert.equal(ev, EV.SYSCALL);
      assert.deepEqual(x.map((_, i) => h(k.reg(task, i))), x.map(h), `round ${round}, ${JSON.stringify(opts)}`);
    }
    if (opts.forceJit) assert(cpu.modules >= 300, `${cpu.modules} modules`);
  }
});

test("estimates of 1/x and 1/sqrt(x), and their steps", async () => {
  // loops over numbers: FRECPE and FRSQRTE of vectors and scalars, then FRECPS and FRSQRTS of a number and the one in the next lane
  const singles = { digits: 23n, last: 255n, out: 160, code: Uint32Array.of(0x3cc10400, 0x4ea1d801, 0x6ea1d802, 0xac810821, 0x5ea1d801, 0x7ea1d802, 0xac810821, 0x0ea1d801, 0x2ea1d802, 0xac810821, 0x6e002003, 0x4e23fc01, 0x4ea3fc02, 0xac810821, 0x5e23fc01, 0x5ea3fc02, 0xac810821, 0xf1000442, 0x54fffdc1, 0xd4000001) };
  const doubles = { digits: 52n, last: 2047n, out: 128, code: Uint32Array.of(0x3cc10400, 0x4ee1d801, 0x6ee1d802, 0xac810821, 0x5ee1d801, 0x7ee1d802, 0xac810821, 0x6e004003, 0x4e63fc01, 0x4ee3fc02, 0xac810821, 0x5e63fc01, 0x5ee3fc02, 0xac810821, 0xf1000442, 0x54fffe21, 0xd4000001) };
  let seed = 1n;
  const random = (bits) => (seed = BigInt.asUintN(64, seed * 6364136223846793005n + 1442695040888963407n)) >> (64n - bits);
  // all of the first 8 bits of a fraction, and any bits behind
  const numbers = ({ digits, last }, exps, signs) => exps.flatMap((e) => signs.flatMap((sign) => Array.from({ length: 256 }, (_, f) =>
    ((sign * (last + 1n) + BigInt(e)) << digits) | (BigInt(f) << (digits - 8n)) | [0n, (1n << (digits - 8n)) - 1n, random(digits - 8n)][f % 3])));
  const IN = 0x20000000, OUT = 0x30080000; // (not the same entries of the TLB)
  // the loop with the interpreter and with the module, which have to give the same. How often the module left:
  const both = async (code, out, input, rounds, fpcr) => {
    const results = [];
    let bails;
    for (const opts of [{ jit: false }, { forceJit: true }]) {
      const { k, cpu } = await boot(opts), task = k.exec(elf, ["prog", "hello"]), { space } = task;
      space.map(0x10000000, 4096, 5, new Uint8Array(code.buffer));
      space.map(IN, Math.ceil(input.length / 4096) * 4096, 3, input);
      space.map(OUT, Math.ceil(rounds * out / 4096) * 4096, 3);
      cpu.x.a64_set_space(space.pgd, space.asid);
      [IN, OUT, rounds].forEach((v, i) => k.setReg(task, i, BigInt(v)));
      k.setPc(task, 0x10000000);
      cpu.dv.setUint32(task.regs + REGS.fpcr, fpcr, true);
      let ev;
      while ((ev = cpu.x.a64_run(task.regs, 1e6, 0)) !== EV.SYSCALL)
        if (ev === EV.FAULT) assert(space.fault(Number(cpu.dv.getBigUint64(cpu.info + 8, true)), cpu.dv.getUint32(cpu.info + 4, true)));
      results.push(k.copyIn(space, OUT, rounds * out));
      bails = cpu.x.a64_jit_stat(4);
    }
    const size = input.length / rounds, at = results[0].findIndex((b, i) => b !== results[1][i]), row = Math.floor(at / out);
    assert.equal(at, -1, `FPCR ${fpcr}: ${Buffer.from(input.slice(row * size, (row + 1) * size)).toString("hex")} gives at ${at % out} ${results.map((o) => Buffer.from(o.slice(at & ~15, (at & ~15) + 16)).toString("hex")).join(" and ")}`);
    return bails;
  };
  for (const kind of [singles, doubles]) for (const fpcr of [0, 1 << 24]) for (const usual of [true, false]) {
    const last = Number(kind.last), half = last >> 1;
    const list = usual ? numbers(kind, [half - 60, half - 1, half, half + 1, half + 2, half + 60], [0n]) : numbers(kind, [0, 1, 2, half, last - 3, last - 2, last - 1, last], [0n, 1n]);
    const input = new Uint8Array((kind === singles ? Uint32Array.from(list, Number) : BigUint64Array.from(list)).buffer), rounds = input.length / 16;
    const bails = await both(kind.code, kind.out, input, rounds, fpcr);
    // the module does all of the usual ones itself, and leaves for pages that are not there yet
    if (usual) assert(bails < 60, `${bails} bails in ${rounds} rounds`);
  }
  // a scalar one of a product whose other lanes are NaNs (an infinity times zero): it says nothing about these
  const input = Float32Array.from({ length: 8 * 200 }, (_, i) => i % 4 === 0 || i % 16 < 8 ? 1 + i / 1000 : i % 8 < 4 ? Infinity : 0);
  for (const insn of [0x5ea1d8c7, 0x7ea1d8c7, 0x5e21fcc7, 0x5ea1fcc7]) // FRECPE, FRSQRTE, FRECPS, FRSQRTS
    await both(Uint32Array.of(0xacc10801, 0x6e22dc26, insn, 0xac811c26, 0xf1000442, 0x54ffff61, 0xd4000001), 32, new Uint8Array(input.buffer), 200, 0);
});

test("floating point basics", async () => {
  for (const opts of [{ jit: false }, { forceJit: true }, { threshold: 20 }]) {
    const { k } = await boot(opts);
    const r = runProgram(k, elf, ["prog", "fp"]);
    assert.equal(r.out, `add=0005af3107a40000\ndiv=00354a6ba7a18000\nfma=00000c9f2c9cd046\nsqrt=000459e622fff165\ncvt=0000000000000000\nnan=7ff8000000000000\ncmp=0000000000000005\nzero=${h(0)}\nidc=8180808081808080\n`, JSON.stringify(opts));
  }
});

test("floats next to the smallest normal number, with flush to zero and without", async () => {
  const flush = new Uint8Array(fs.readFileSync(path.join(dir, "bin/flush")));
  const run = async (opts) => runProgram((await boot(opts)).k, flush, ["flush"]).out;
  const soft = await run({ jit: false });
  // the output on qemu-aarch64
  assert.equal(createHash("sha256").update(soft).digest("hex"), "f15713544b25a495a0b0c038e8660d2c3d66bf85f3b363e9d8637f81248883ee");
  assert.deepEqual((await run()).split("\n"), soft.split("\n"));
});

test("results as on qemu-aarch64", async () => {
  const { k } = await boot();
  assert.equal(runProgram(k, elf, ["prog", "mix", "20000", "7"]).out, "mix=8daeb883672882c4\n");
  assert.equal(runProgram(k, elf, ["prog", "work", "100000", "7"]).out, "work=01cba3a5c276d96d\n");
});

test("two tasks that take turns give the results of one task alone", async () => {
  const { k } = await boot();
  const alone = [runProgram(k, elf, ["prog", "mix", "20000", "5"]).out, runProgram(k, elf, ["prog", "mix", "30000", "9"]).out];
  const a = k.exec(elf, ["prog", "mix", "20000", "5"]), b = k.exec(elf, ["prog", "mix", "30000", "9"]);
  const outs = ["", ""]; let live = [a, b], switches = 0;
  while (live.length) {
    for (const t of live.slice()) {
      k.out = "";
      const r = k.run(t, 20_000, 1);
      outs[t === a ? 0 : 1] += k.out;
      if (r === "exit") live = live.filter((x) => x !== t);
      else { assert.equal(r, "budget"); switches++; }
    }
  }
  assert.deepEqual(outs, alone);
  assert(switches > 50);
});

test("more address spaces than the CPU keeps, with other code and data at the same addresses", async () => {
  const CODE = 0x10000000, DATA = 0x20000000, ROUNDS = 40;
  // (in the kernel of a node, the first CPU keeps some elsewhere than the others, and the last one keeps fewer)
  const [own] = WebAssembly.Module.customSections(new WebAssembly.Module(fs.readFileSync(wasm)), "cpus"), last = own && new Uint32Array(own, 0, 1)[0] - 1;
  for (const opts of [{ jit: false }, { forceJit: true }, { threshold: 20 }, ...(last ? [{ forceJit: true, cpu: 1 }, { forceJit: true, cpu: last }] : [])]) {
    const { k, cpu } = await boot(opts);
    let seed = 7;
    const random = (n) => (seed = (Math.imul(seed, 1103515245) + 12345) >>> 0, (seed >>> 16) % n);
    // two pages that jump to each other, so that the cells of the JIT lead from one to the other
    const fill = (s) => {
      s.n = 1 + random(1000);
      const code = new Uint32Array(1030);
      code.set([0xd2800000 | s.n << 5, 0x14000000 | 0xffc >> 2]); // x0 = n, jump to the other page
      code.set([0x8b000063, 0x91000063 | s.n << 10, 0xf9400041, 0xf1000484, 0x54000001 | (-0x1010 >> 2 & 0x7ffff) << 5, 0xd4000001], 1024); // x3 += x0 + n, x1 = data, x4 -= 1, back
      s.task.space.map(CODE, 8192, 5, new Uint8Array(code.buffer));
      s.task.space.map(DATA, 4096, 3, new Uint8Array(BigUint64Array.of(BigInt(s.n)).buffer));
    };
    // the first ones have the CPU to themselves for a while, then there are more and more
    const all = Array.from({ length: 24 }, () => ({ task: k.exec(elf, ["prog", "hello"]) }));
    all.forEach(fill);
    const run = ({ task }) => {
      for (let faults = 0; ; faults++) {
        const ev = cpu.x.a64_run(task.regs, 1e6, 0), at = Number(cpu.dv.getBigUint64(cpu.info + 8, true));
        if (ev !== EV.FAULT || at < 4096) return ev;
        assert(faults < 10 && task.space.fault(at, cpu.dv.getUint32(cpu.info + 4, true)), `fault at ${at.toString(16)}`);
      }
    };
    // a TLB that nobody used yet has no entry of the page at 0 either
    for (const { task } of all) {
      cpu.x.a64_set_space(task.space.pgd, task.space.asid);
      k.setPc(task, CODE + 4096 + 8);
      k.setReg(task, 2, 8n);
      assert.equal(run({ task }), EV.FAULT);
    }
    let before = all[0];
    for (let turn = 0; turn < 1500; turn++) {
      const s = all[random(3 + turn * 21 / 1500 | 0)], { task } = s;
      if (!random(20)) fill(s); // a program that replaces its pages, or
      if (!random(8)) cpu.x.a64_flush_asid(before.task.space.asid); // all is flushed, as when a process ends: the next one gets its TLB
      before = s;
      cpu.x.a64_set_space(task.space.pgd, task.space.asid);
      k.setPc(task, CODE);
      [[2, DATA], [3, 0], [4, ROUNDS]].forEach(([r, v]) => k.setReg(task, r, BigInt(v)));
      assert.equal(run(s), EV.SYSCALL);
      assert.deepEqual([k.reg(task, 1), k.reg(task, 3)].map(Number), [s.n, 2 * s.n * ROUNDS], `turn ${turn}, ${JSON.stringify(opts)}`);
    }
  }
});

test("processes that run the same pages of code, and then not the same any more", async () => {
  const CODE = 0x10000000, PAGES = 64, SPACES = 6;
  for (const opts of [{ jit: false }, { threshold: 20 }]) {
    const { k, cpu } = await boot(opts), { u32 } = cpu;
    cpu.x.a64_jit_config(15, 800);
    let seed = 11, ended = 0;
    const random = (n) => (seed = (Math.imul(seed, 1103515245) + 12345) >>> 0, (seed >>> 16) % n);
    // three versions of each page: x3 += a number, and on to the next page. The last one goes back x4 times.
    const pages = Array.from({ length: PAGES }, (_, i) => [0, 1, 2].map((version) => {
      const phys = k.allocPage(), n = 1 + i * 3 + version;
      u32.set(i < PAGES - 1 ? [0x91000063 | n << 10, 0x14000000 | 0xffc >> 2]
        : [0x91000063 | n << 10, 0xf1000484, 0x54000001 | (-((PAGES - 1) * 4096 + 8) >> 2 & 0x7ffff) << 5, 0xd4000001], phys >> 2);
      cpu.x.a64_code_changed(phys, phys + 4096);
      return { phys, n };
    }));
    // has: what its page tables say (null: nothing yet), wants: what a fault gives
    const start = () => ({ task: k.exec(elf, ["prog", "hello"]), has: Array(PAGES).fill(null), wants: Array(PAGES).fill(0) });
    const set = (s, i, page) => {
      const p = s.task.space.pteAddr(CODE + i * 4096, true);
      u32[p >> 2] = page ? page.phys | 1 | 4 : 0; // present, executable
      u32[(p >> 2) + 1] = 0;
      s.has[i] = page;
    };
    const flush = (s, i) => cpu.x.a64_flush_range(s.task.space.asid, BigInt(CODE + i * 4096), BigInt(CODE + (i + 1) * 4096));
    const all = Array.from({ length: SPACES }, start);
    for (let turn = 0; turn < 100000; turn++) {
      const at = random(SPACES), quiet = turn % 1000 < 800, what = random(turn % 1000 < 840 ? 60 : 400), i = random(2) ? PAGES - 1 - random(20) : random(PAGES);
      let s = all[at];
      // the code of a page is written again: all cells are gone, and the CPU asks again who has which page
      if (turn % 1000 === 800) cpu.x.a64_code_changed(pages[PAGES - 1][0].phys, pages[PAGES - 1][0].phys + 4096);
      // (and quiet times, in which they come together again)
      if (!quiet) {
        if (what < 8 && s.has[i]) { set(s, i, null); flush(s, i); } // the page is taken away, and comes back at a fault
        else if (what < 16) { s.wants[i] = random(3); if (s.has[i]) { set(s, i, null); flush(s, i); } } // another one comes. Without a flush if there was none
        else if (what < 20) { set(s, i, pages[i][s.wants[i] = random(3)]); flush(s, i); }
        else if (what < 22) { cpu.x.a64_flush_asid(s.task.space.asid); }
        else if (what < 24) {
          // a process ends, and nobody says so: its page tables are any memory now
          const p = s.task.space.pteAddr(CODE, true) & ~0xfff;
          u32.fill(0xfffffff5, p >> 2, (p >> 2) + 1024);
          s = all[at] = start();
          ended++;
        } else if (what < 30) s.wants.forEach((_, j) => { if (s.wants[j]) { s.wants[j] = 0; if (s.has[j]) { set(s, j, null); flush(s, j); } } }); // like the others again
      }
      const { task } = s;
      cpu.x.a64_set_space(task.space.pgd, task.space.asid);
      // most turns run only the last pages
      const from = random(4) ? PAGES - 1 - random(20) : 0, more = random(5) ? 0 : 1;
      k.setPc(task, CODE + from * 4096);
      k.setReg(task, 3, 0n);
      k.setReg(task, 4, BigInt(1 + more));
      let ev;
      while ((ev = cpu.x.a64_run(task.regs, 1e6, 0)) === EV.FAULT) {
        const j = (Number(cpu.dv.getBigUint64(cpu.info + 8, true)) - CODE) / 4096 | 0;
        assert(!s.has[j], `turn ${turn}: a fault in page ${j}, which is there`);
        set(s, j, pages[j][s.wants[j]]);
      }
      assert.equal(ev, EV.SYSCALL);
      assert.equal(Number(k.reg(task, 3)), s.has.reduce((sum, page, j) => sum + (more || j >= from ? page.n : 0) + (more && j >= from ? page.n : 0), 0), `turn ${turn}, ${JSON.stringify(opts)}`);
    }
    assert(ended > 5, `${ended} ended`);
    // (a machine with several CPUs does not share them)
    if (opts.jit !== false && !WebAssembly.Module.customSections(new WebAssembly.Module(fs.readFileSync(wasm)), "cpus").length) assert(cpu.x.a64_jit_stat(18) > 10, `joined ${cpu.x.a64_jit_stat(18)} times`);
  }
});

test("a process that leaves the ones it shares jumps with, and comes back with another page", async () => {
  const CODE = 0x10000000, LAST = 39;
  const { k, cpu } = await boot({ threshold: 20 }), { u32 } = cpu, joined = () => cpu.x.a64_jit_stat(18);
  if (WebAssembly.Module.customSections(new WebAssembly.Module(fs.readFileSync(wasm)), "cpus").length) return; // several CPUs share none
  cpu.x.a64_jit_config(15, 800);
  const page = (...words) => { const phys = k.allocPage(); u32.set(words, phys >> 2); cpu.x.a64_code_changed(phys, phys + 4096); return phys; };
  // pages 0 to 39: x3 += 1, x4 times. Then page 40, which has two versions, x5 times: x3 += n
  const common = Array.from({ length: LAST }, () => page(0x91000463, 0x14000000 | 0xffc >> 2));
  common.push(page(0x91000463, 0xf1000484, 0x54000001 | (-(LAST * 4096 + 8) >> 2 & 0x7ffff) << 5, 0xb5000005 | 0xff4 >> 2 << 5, 0xd4000001));
  const extra = [1000, 2000].map((n) => page(0x91000063 | n << 10, 0xd10004a5, 0x14000000 | (-0xffc >> 2 & 0x3ffffff)));
  const set = (task, i, phys, flush) => {
    const p = task.space.pteAddr(CODE + i * 4096, true);
    u32[p >> 2] = phys ? phys | 1 | 4 : 0; u32[(p >> 2) + 1] = 0;
    if (flush) cpu.x.a64_flush_range(task.space.asid, BigInt(CODE + i * 4096), BigInt(CODE + (i + 1) * 4096));
  };
  const run = (task, version, times) => {
    cpu.x.a64_set_space(task.space.pgd, task.space.asid);
    k.setPc(task, CODE); k.setReg(task, 3, 0n); k.setReg(task, 4, 2n); k.setReg(task, 5, BigInt(times));
    assert.equal(cpu.x.a64_run(task.regs, 1e6, 0), EV.SYSCALL);
    assert.equal(Number(k.reg(task, 3)), 2 * (LAST + 1) + times * 1000 * version);
  };
  const together = (n, ...tasks) => { for (let i = 0; i < 2000 && joined() < n; i++) for (const t of tasks) run(t, 0, 0); assert.equal(joined(), n); };
  const [a, b, c] = Array.from({ length: 3 }, () => { const t = k.exec(elf, ["prog", "hello"]); common.forEach((phys, i) => set(t, i, phys)); return t; });
  together(2, a, b, c);
  // two of them have the page, the third not yet: no cell
  for (const t of [a, b]) { set(t, LAST + 1, extra[0]); run(t, 1, 500); }
  // (their modules are made now, and that dropped all cells: again)
  for (let i = 0; i < 20; i++) for (const t of [a, b, c]) run(t, 0, 0);
  for (const t of [a, b]) run(t, 1, 3);
  // one leaves, gets the other version, and comes back
  set(b, 5, 0, true); set(b, 5, common[5]);
  set(b, LAST + 1, extra[1], true);
  together(3, a, b);
  // now the third has the page as well
  set(c, LAST + 1, extra[0]);
  for (let i = 0; i < 5; i++) { run(c, 1, 500); run(a, 1, 3); run(b, 2, 3); }
});

test("pending ends a run, a budget is kept, single step", async () => {
  const { k, cpu } = await boot();
  const t = k.exec(elf, ["prog", "work", "1000000", "1"]);
  cpu.x.a64_set_space(t.space.pgd, t.space.asid); k.current = t;
  // into the loop
  assert.equal(k.run(t, 50_000, 1), "budget");
  cpu.u32[cpu.info >> 2] = 1;
  assert.equal(cpu.x.a64_run(t.regs, 100_000, 0), EV.PENDING);
  cpu.u32[cpu.info >> 2] = 0;
  const i0 = cpu.icount;
  assert.equal(cpu.x.a64_run(t.regs, 10_000, 0), EV.BUDGET);
  const ran = cpu.icount - i0;
  assert(ran >= 10_000 && ran < 10_100, `ran ${ran}`);
  for (let i = 0; i < 200; i++) {
    const pc = k.pc(t), i1 = cpu.icount;
    assert.equal(cpu.x.a64_run(t.regs, 10_000, 1), EV.STEP);
    assert.equal(cpu.icount - i1, 1);
    assert.notEqual(k.pc(t), pc);
  }
  k.out = "";
  assert.equal(k.run(t), "exit");
  assert.equal(k.out, runProgram(k, elf, ["prog", "work", "1000000", "1"]).out);
});

test("a page is compiled later, the more of it runs, and only with what still runs", async () => {
  // instructions until the page of a loop has its module: `once` more run before, `n` are in the loop
  const compiled = async (n, once = 0, opts = {}) => {
    const { k, cpu } = await boot(opts), t = k.exec(elf, ["prog", "hello"]), at = 0x10000000;
    const words = new Uint32Array(1024).fill(0x91000400); // add x0, x0, #1
    words[once + n - 1] = 0x14000000 | (-(n - 1) & 0x3ffffff); // b
    t.space.map(at, 4096, 5, new Uint8Array(words.buffer));
    k.setPc(t, at);
    const i0 = cpu.icount;
    while (!cpu.x.a64_jit_stat(0)) assert.equal(k.run(t, 1000, 1), "budget");
    return { after: cpu.icount - i0, bytes: cpu.x.a64_jit_stat(1) };
  };
  const near = (a, b, by) => assert(Math.abs(a - b) < by, `${a} instead of ${b}`);
  const [small, middle, large] = [await compiled(10), await compiled(500), await compiled(990)];
  const half = middle.after - small.after;
  assert(half > 100_000, `${small.after}, ${middle.after} instructions`);
  near(large.after - middle.after, half, half / 20);
  assert(large.bytes > middle.bytes && middle.bytes > 5 * small.bytes, `${small.bytes}, ${middle.bytes}, ${large.bytes} bytes`);
  // (a quarter of the time is for what ran until then)
  const later = await compiled(10, 900);
  assert(later.bytes < 2 * small.bytes, `${later.bytes} bytes`);
  near(later.after, large.after / 5 + small.after * 4 / 5, large.after / 20);
  // a setting of the host is for every page, and it holds although the CPU starts after it
  near((await compiled(990, 0, { threshold: 50_000 })).after, 62_500, 5000);
});

test("a loop stays one block after interrupts and rare bails, and not when jumps go into it", async () => {
  const at = 0x10000000, loop = 16, turn = 10; // the loop is behind 16 instructions
  const adds = () => { const w = new Uint32Array(1024).fill(0x91000400); w[loop + turn - 1] = 0x14000000 | (-(turn - 1) & 0x3ffffff); return w; }; // add x0, x0, #1; b
  // the modules that the page gets in so many slices
  const modules = async (words, budget, slices, x1 = 0, times = 1) => {
    const made = [], { k, cpu } = await boot({ onModule: (code) => made.push(code) }), t = k.exec(elf, ["prog", "hello"]);
    made.length = 0;
    t.space.map(at, 4096, 5, new Uint8Array(words.buffer));
    k.setPc(t, at);
    for (let i = 0; i < times; i++) {
      t.space.map(at + 4096, 64 << 20, 3);
      k.setReg(t, 1, BigInt(x1));
      assert.equal(k.run(t, budget, slices), "budget", t.killed);
    }
    return Object.assign(made.map((code) => createHash("sha256").update(code).digest("hex").slice(0, 16)), { blocks: cpu.x.a64_jit_stat(70) });
  };
  for (const budget of [10_000_000, 997, 1003, 1009]) {
    const made = await modules(adds(), budget, Math.ceil(400_000 / budget));
    assert.deepEqual([made.length, made.blocks], [1, 1], `interrupts after ${budget} instructions`);
  }

  // ldr x2, [x1], #64 in the middle: a page fault or a miss in the TLB every 64 turns
  const load = adds();
  load[loop + 5] = 0xf8440422;
  const made = await modules(load, 600, 14_000, at + 4096);
  assert(made.length >= 1);
  assert.equal(made.blocks, made.length);

  // the loop of memset on new pages: stp x0, x0, [x1]; stp x0, x0, [x1, #64]!; subs x3, x3, #1; b.ne. Its head has the faults
  const set = new Uint32Array(1024).fill(0x91000400);
  set.set([0xa9000020, 0xa9840020, 0xf1000463, 0x54ffffa1], loop);
  const zero = await modules(set, 200, 14_000, at + 4096, 8);
  assert(zero.length >= 1);
  assert.equal(zero.blocks, zero.length);

  // ldr x2, [x1] over the end of a page: a bail in each turn, so the module gets an entry behind it
  load[loop + 5] = 0xf9400022;
  const crossing = await modules(load, 100_000, 100, at + 8188);
  assert(crossing.blocks > crossing.length, `${crossing.blocks} blocks in ${crossing.length} modules`);

  // each turn begins in the middle: br x1
  const middle = adds();
  middle[loop + turn - 1] = 0xd61f0020;
  const [direct] = await modules(middle, 10_000_000, 1, at + 4 * loop), [inside] = await modules(middle, 10_000_000, 1, at + 4 * (loop + 5));
  assert(direct && inside && direct !== inside);
});

test("a setting before the start of the CPU leaves the samples as they are", async () => {
  const [tick, set] = await Promise.all([{}, { jit: false }].map(async (opts) => (await boot(opts)).cpu.x.a64_jit_stat(16)));
  assert.equal(tick, 1024);
  assert.equal(set, tick);
});

test("calls and returns of modules: deep, to another place, through a jump", async () => {
  const calls = new Uint8Array(fs.readFileSync(path.join(dir, "bin/calls")));
  const res = [];
  for (const [jit, threshold] of [[false, 0], [true, 0], [true, 20], [true, 1000]]) {
    const { k, cpu } = await boot({ jit });
    if (threshold) cpu.x.a64_jit_config(1, threshold);
    const r = runProgram(k, calls, ["calls"]);
    assert.equal(r.r, "exit"); assert.equal(r.status, 15174000 % 128);
    res.push(r.instructions);
    if (jit) assert(cpu.modules >= (threshold ? 3 : 1), `${cpu.modules} modules`);
  }
  assert.deepEqual(res, [res[0], res[0], res[0], res[0]]);
});

test("no tail calls between modules in the versions of Safari that end the page at one", async (t) => {
  const safari = (version, system = "iPhone; CPU iPhone OS 18_7 like Mac OS X") => `Mozilla/5.0 (${system}) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/${version} Mobile/15E148 Safari/604.1`;
  const other = (name, system = "18_7") => `Mozilla/5.0 (iPhone; CPU iPhone OS ${system} like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) ${name} Mobile/15E148 Safari/604.1`;
  for (const agent of [safari("27.0"), safari("27.2.1"), safari("27.1", "Macintosh; Intel Mac OS X 10_15_7"), other("CriOS/163.0.7000.10"), other("FxiOS/160.0", "27_2")])
    assert.equal(tailCalls(agent), false, agent);
  for (const agent of ["", "Node.js/26", safari("27.3"), safari("27.10"), safari("28.0", "Macintosh; Intel Mac OS X 10_15_7"), other("CriOS/163.0.7000.10", "27_3"),
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/162.0.0.0 Safari/537.36",
    "Mozilla/5.0 (X11; Linux x86_64; rv:160.0) Gecko/20100101 Firefox/160.0"])
    assert.equal(tailCalls(agent), true, agent);

  const calls = new Uint8Array(fs.readFileSync(path.join(dir, "bin/calls")));
  const run = async (userAgent) => {
    t.mock.getter(globalThis, "navigator", () => ({ userAgent }));
    const { k, cpu } = await boot();
    t.mock.restoreAll();
    cpu.x.a64_jit_config(1, 20);
    const r = runProgram(k, calls, ["calls"]);
    return { r: r.r, status: r.status, instructions: r.instructions, modules: cpu.modules, bytes: cpu.moduleBytes };
  };
  const all = await run(safari("27.3")), without = await run(safari("27.2"));
  assert(without.bytes < all.bytes, `${without.bytes} and ${all.bytes} bytes`);
  assert.deepEqual({ ...without, bytes: 0 }, { ...all, bytes: 0 });
});

test("busybox (Alpine, static, musl)", async () => {
  const { k } = await boot();
  k.files.set("/bin/busybox", busybox);
  k.files.set("/data", new Uint8Array(100000).map((_, i) => (i * 7 + (i >> 8)) & 255));
  const bb = (...argv) => { const r = runProgram(k, busybox, argv); assert.equal(r.r, "exit", r.killed); return r.out; };
  assert.equal(bb("echo", "hello", "world"), "hello world\n");
  assert.equal(bb("sh", "-c", "i=0; while [ $i -lt 2000 ]; do i=$((i+1)); done; echo $i"), "2000\n");
  assert.equal(bb("sha256sum", "/data"), "eb7ef7dfed5b0b4c4b3e6f9d1b89b5b9d7e3d0a5c2ba1f0ef1bd9f8e7a4c0c10  /data\n".replace(/^\S+/, createHash("sha256").update(k.files.get("/data")).digest("hex")));
  assert.equal(bb("md5sum", "/data"), createHash("md5").update(k.files.get("/data")).digest("hex") + "  /data\n");
  assert.equal(bb("awk", 'BEGIN { x=0; for (i=1;i<=1000;i++) x+=sqrt(i)/3.7; printf "%.6f %e %d\\n", x, x*1e10, x }'), "5702.015105 5.702015e+13 5702\n");
  assert.equal(bb("printf", "%f %5.2f %s\\n", "3.14159", "2.5", "hi"), "3.141590  2.50 hi\n");
  assert.equal(bb("sh", "-c", "echo $((12345678 * 87654321 / 1234 % 100000)) $((1 << 40))"), "33528 1099511627776\n");
  const gz = (() => { const r = runProgram(k, busybox, ["gzip", "-c", "/data"]); return Buffer.concat(r.task ? k.outBytes : []); })();
  assert.deepEqual(new Uint8Array((await import("node:zlib")).gunzipSync(gz)), k.files.get("/data"));
});

// The interpreter has kinds of its own for the usual forms of frequent instructions and for
// pairs of them. A single step has none of that, and difftest checks its instructions.
test("random code gives the state of a single step", async () => {
  let seed = 11;
  const rnd = (n) => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return Math.floor((seed >>> 8) / 2 ** 24 * n); };
  const pick = (a) => a[rnd(a.length)];
  const r = () => rnd(12) ? rnd(16) : 31;                      // x0-x15, and XZR or SP
  const base = () => 20 + rnd(4), sf = () => (rnd(3) ? 1 : 0) * 2 ** 31, lsl = () => rnd(3) ? 0 : rnd(3) << 22 | rnd(32) << 10;
  const three = (op) => sf() + (op | r() << 16 | r() << 5 | r());
  // a jump over one to three of the steps below
  const jump = (bit, op) => ({ op, bit, over: 1 + rnd(3) });
  const make = [
    () => sf() + (0x2a0003e0 | r() << 16 | r()), () => sf() + (0x2a0003e0 | r() << 16 | r()),            // mov
    () => three(pick([0x0b000000, 0x2b000000, 0x4b000000, 0x6b000000]) | lsl()),                         // add, adds, sub, subs
    () => sf() + (0x6b00001f | lsl() | r() << 16 | r() << 5),                                            // cmp
    () => sf() + (0x7100001f | rnd(4096) << 10 | (rnd(9) ? 0 : 1 << 22) | r() << 5),                     // cmp with an immediate value
    () => sf() + (pick([0x11000000, 0x31000000, 0x51000000, 0x71000000]) | rnd(4096) << 10 | (rnd(5) ? 0 : 1 << 22) | r() << 5 | r()),
    () => three(pick([0x0a000000, 0x0a200000, 0x2a000000, 0x4a000000, 0x6a000000, 0x6a200000]) | lsl()),
    () => pick([0x12000000, 0x32000000, 0x72000000]) + (rnd(32) << 16 | rnd(31) << 10 | r() << 5 | r()),
    () => pick([0x92400000, 0xb2400000, 0xf2400000]) + (rnd(64) << 16 | rnd(63) << 10 | r() << 5 | r()),
    () => sf() + (0x52800000 | rnd(2) << 21 | rnd(65536) << 5 | r()),
    () => 0xd3400000 + (rnd(64) << 16 | rnd(64) << 10 | r() << 5 | r()),
    () => pick([0xd503201f, 0xdac00c00 + (r() << 5 | r()), 0x90000000 + (rnd(4) << 5 | r())]),            // nop, rev, adrp
    () => sf() + (pick([0x7a400000, 0x7a400800]) | r() << 16 | rnd(16) << 12 | r() << 5 | rnd(16)),
    () => pick([0xf9400000, 0xf9000000, 0xb9400000, 0xb9000000, 0x79400000, 0x39400000]) + (rnd(64) << 10 | base() << 5 | r()),
    () => pick([0xf8400000, 0xad400000, 0xad000000]) + (rnd(8) << 15 | rnd(8) << 10 & 0x7000 | base() << 5 | rnd(16)), // ldur, ldp and stp of q
    () => pick([0xf9400000, 0xb9400000]) + (rnd(64) << 10 | base() << 5 | r()),
    () => pick([0xf8606800, 0x38606800]) + (24 << 16 | base() << 5 | r()),                                // with a register offset
    () => { const a = rnd(16); return pick([0xa9400000, 0xa9000000, 0xa8c00000, 0xa9800000]) + (rnd(8) << 15 | (a + 1) % 16 << 10 | base() << 5 | a); },
    () => jump(5, 0x54000000 + rnd(16)), () => jump(5, 0x54000000 + rnd(2)),
    () => jump(5, sf() + (pick([0x34000000, 0x35000000]) | r())),
    () => jump(5, pick([0x36000000, 0x37000000]) + (rnd(32) << 19 | r())),
    () => jump(0, pick([0x14000000, 0x94000000])),
    () => [0x1000005e, pick([0xd65f03c0, 0xd61f03c0, 0xd63f03c0])],                       // adr x30; ret, br, blr
  ];
  const steps = Array.from({ length: 60000 }, () => [pick(make)()].flat()), at = [0];
  for (const w of steps) at.push(at.at(-1) + w.length);
  steps.forEach((w, j) => { if (w[0].op) w[0] = w[0].op + ((at[Math.min(j + 1 + w[0].over, steps.length)] - at[j]) << w[0].bit); });
  const n = at.at(-1), code = new Uint32Array(n + 3), data = Uint8Array.from({ length: 1 << 18 }, () => rnd(256)), regs = Array.from({ length: 16 }, () => BigInt(rnd(2 ** 24)) << BigInt(rnd(40)));
  // three rounds: subs x25, x25, 1; b.ne; svc
  code.set([...steps.flat(), 0xf1000739, 0x54000001 | ((-(n + 1) & 0x7ffff) << 5), 0xd4000001]);
  const states = [];
  for (const step of [0, 1]) {
    const { k, cpu } = await boot({ jit: false });
    const t = k.exec(elf, ["prog", "hello"]);
    t.space.map(0x100000, code.byteLength, 7, new Uint8Array(code.buffer));
    t.space.map(0x800000, data.length, 3, data);
    regs.forEach((v, j) => k.setReg(t, j, v));
    for (let j = 0; j < 4; j++) k.setReg(t, 20 + j, BigInt(0x810000 + j * 0x8000));
    k.setReg(t, 24, 0x120n); k.setReg(t, 25, 3n); k.setPc(t, 0x100000);
    cpu.x.a64_set_space(t.space.pgd, t.space.asid);
    let ev; const i0 = cpu.icount;
    do {
      ev = cpu.x.a64_run(t.regs, 1e6, step);
      if (ev === EV.FAULT) assert(t.space.fault(Number(cpu.dv.getBigUint64(cpu.info + 8, true)), cpu.dv.getUint32(cpu.info + 4, true)));
    } while (ev === EV.STEP || ev === EV.FAULT || ev === EV.BUDGET);
    assert.equal(ev, EV.SYSCALL);
    states.push({ pc: k.pc(t), n: cpu.icount - i0, pstate: cpu.dv.getUint32(t.regs + 264, true), regs: Array.from({ length: 32 }, (_, j) => h(k.reg(t, j))), data: createHash("sha256").update(k.copyIn(t.space, 0x800000, data.length)).digest("hex") });
  }
  assert(states[0].n > 100000);
  assert.deepEqual(states[0], states[1]);
});

// Three pages of code with one place in the TLB for code, as in a program with more than 4 MiB of it. A module that
// jumps to a page that lost its place goes on in the module of that page, and does not return to the interpreter.
test("modules call each other when their pages share a place in the TLB for code", async () => {
  const { k, cpu } = await boot({ jit: true }), t = k.exec(elf, ["prog", "hello"]), N = 200000;
  const page = (at, words) => { const code = new Uint32Array(1024); code.set(words); t.space.map(at, 4096, 7, new Uint8Array(code.buffer)); };
  // loop: eor x5, x5, 1; ldr x4, [x6, x5, lsl 3]; blr x4; subs x3, x3, 1; b.ne loop; svc
  page(0x100000, [0xd24000a5, 0xf86578c4, 0xd63f0080, 0xf1000463, 0x54ffff81, 0xd4000001]);
  // add x0, x0, 1 or 3, ten times (too long for the place of its call); ret
  page(0x500000, [...Array(10).fill(0x91000400), 0xd65f03c0]);
  page(0x900000, [...Array(10).fill(0x91000c00), 0xd65f03c0]);
  t.space.map(0x800000, 16, 3, new Uint8Array(new BigUint64Array([0x500000n, 0x900000n]).buffer));
  k.setReg(t, 0, 0n); k.setReg(t, 3, BigInt(N)); k.setReg(t, 5, 0n); k.setReg(t, 6, 0x800000n); k.setPc(t, 0x100000);
  cpu.x.a64_set_space(t.space.pgd, t.space.asid);
  let ev;
  do {
    ev = cpu.x.a64_run(t.regs, 1e6, 0);
    if (ev === EV.FAULT) assert(t.space.fault(Number(cpu.dv.getBigUint64(cpu.info + 8, true)), cpu.dv.getUint32(cpu.info + 4, true)));
  } while (ev === EV.FAULT || ev === EV.BUDGET);
  assert.equal(ev, EV.SYSCALL);
  assert.equal(k.reg(t, 0), BigInt(N * 20));
  const entered = cpu.x.a64_jit_stat(3) >>> 0;
  assert(entered < N / 10, `${entered} times into a module from the interpreter`);
});
