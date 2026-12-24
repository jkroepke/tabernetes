// SPDX-License-Identifier: MIT
// Tests of the AArch64 CPU with a tiny kernel in JavaScript: node --test test/
// Needs ../dist/a64-cpu.wasm (../build.sh) and test/bin (test/build.sh).
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert";
import { test } from "node:test";
import { loadCPU, Kernel, runProgram, EV, REGS } from "./a64user.mjs";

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
  ];
  assert.equal(seen.length, want.length);
  want.forEach((w, i) => { for (const key in w) assert.equal(seen[i][key], w[key], `fault ${i}: ${key}`); });
  assert.equal(seen[9].addr, seen[9].pc); assert.equal(seen[9].pc & 3, 2);
});

test("exclusives and atomics", async () => {
  const { k } = await boot();
  const r = runProgram(k, elf, ["prog", "atomic"]);
  assert.equal(r.out, `ldxr=${h(0xbbd)}\nretries=${h(0)}\nstxr=${h(1)}\nclrex=${h(1)}\nldadd=${h(0xb31cb4fe)}\ncas=${h(0x2dde7d)}\ncasfail=${h(0x12d15)}\nsmax=${h(0x12d15)}\ncasp=${h(0x3fc)}\n`);
});

test("code that changes: IC IVAU and a new mapping", async () => {
  const { k } = await boot();
  const r = runProgram(k, elf, ["prog", "code"]);
  assert.equal(r.out, [1, 2, 3, 4].map((n, i) => `${"abcd"[i]}=${h(n * 300000)}\n`).join(""));
});

test("CRC32 and AdvSIMD that a module leaves to the code of the interpreter", async () => {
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

test("floating point basics", async () => {
  const { k } = await boot();
  const r = runProgram(k, elf, ["prog", "fp"]);
  assert.equal(r.out, `add=0005af3107a40000\ndiv=00354a6ba7a18000\nfma=00000c9f2c9cd046\nsqrt=000459e622fff165\ncvt=0000000000000000\nnan=7ff8000000000000\ncmp=0000000000000005\n`);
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

test("busybox (Alpine, static, musl)", async () => {
  const { k } = await boot();
  k.files.set("/bin/busybox", busybox);
  k.files.set("/data", new Uint8Array(100000).map((_, i) => (i * 7 + (i >> 8)) & 255));
  const bb = (...argv) => { const r = runProgram(k, busybox, argv); assert.equal(r.r, "exit", r.killed); return r.out; };
  assert.equal(bb("echo", "hello", "world"), "hello world\n");
  assert.equal(bb("sh", "-c", "i=0; while [ $i -lt 2000 ]; do i=$((i+1)); done; echo $i"), "2000\n");
  assert.equal(bb("sha256sum", "/data"), "eb7ef7dfed5b0b4c4b3e6f9d1b89b5b9d7e3d0a5c2ba1f0ef1bd9f8e7a4c0c10  /data\n".replace(/^\S+/, (await import("node:crypto")).createHash("sha256").update(k.files.get("/data")).digest("hex")));
  assert.equal(bb("md5sum", "/data"), (await import("node:crypto")).createHash("md5").update(k.files.get("/data")).digest("hex") + "  /data\n");
  assert.equal(bb("awk", 'BEGIN { x=0; for (i=1;i<=1000;i++) x+=sqrt(i)/3.7; printf "%.6f %e %d\\n", x, x*1e10, x }'), "5702.015105 5.702015e+13 5702\n");
  assert.equal(bb("printf", "%f %5.2f %s\\n", "3.14159", "2.5", "hi"), "3.141590  2.50 hi\n");
  assert.equal(bb("sh", "-c", "echo $((12345678 * 87654321 / 1234 % 100000)) $((1 << 40))"), "33528 1099511627776\n");
  const gz = (() => { const r = runProgram(k, busybox, ["gzip", "-c", "/data"]); return Buffer.concat(r.task ? k.outBytes : []); })();
  assert.deepEqual(new Uint8Array((await import("node:zlib")).gunzipSync(gz)), k.files.get("/data"));
});
