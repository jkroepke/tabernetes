#!/usr/bin/env node
// The wasm kernel against the pod VM of today (the i386 kernel of tabernetes in
// full-system v86), with the same initramfs: a static busybox and prog.c of v86
// (tests/user/prog.c, built with gcc -m32). Node.js 24+.
//
//   bench.mjs [rounds]        alternating rounds in new processes, prints medians
//   bench.mjs one wasm|v86    one run, prints JSON
//
// BUSYBOX     static linux/386 busybox
// V86_DIR     checkout of jkroepke/v86 with build/v86.wasm, build/libv86.mjs, build/v86-user.wasm
// VMLINUX     vmlinux of a tabernetes release (vm/vmlinux of tabernetes.tar.gz)
// WASMKERNEL_DIST  directory with vmlinux.wasm (default ../dist)
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { cpio } from "../host/cpio.mjs";

const here = import.meta.dirname;
const env = process.env;
const dist = env.WASMKERNEL_DIST ?? path.join(here, "../dist");
const v86dir = env.V86_DIR;
const MEMORY = 256 << 20;
const N = { getpid: 1_000_000, fork: 300, work: 100_000_000 };

// every step ends with a line "@name" that the host timestamps
const INIT = `#!/bin/sh
echo @boot
/bin/prog getpid ${N.getpid}
echo @getpid
i=0; while [ $i -lt ${N.fork} ]; do /bin/true; i=$((i+1)); done
echo @fork
/bin/prog work ${N.work}
echo @work
i=0; while [ $i -lt 20000 ]; do i=$((i+1)); done
echo @shloop
head -c 4000000 /bin/busybox | sha256sum
echo @sha256
head -c 2000000 /bin/busybox | gzip | wc -c
echo @gzip
echo @end
`;

function initramfs() {
  const prog = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "wkbench-")), "prog");
  execFileSync(env.CC || "gcc", ["-m32", "-O2", "-static", "-nostdlib", "-ffreestanding", "-fno-pic", "-no-pie",
    "-fno-stack-protector", "-fno-asynchronous-unwind-tables", "-Wl,--build-id=none", "-o", prog, path.join(v86dir, "tests/user/prog.c")]);
  return cpio([
    ...["bin", "dev", "proc", "sys", "tmp"].map((name) => ({ name, dir: true })),
    { name: "dev/console", dev: [5, 1] },
    { name: "dev/null", dev: [1, 3], mode: 0o666 },
    { name: "bin/busybox", mode: 0o755, data: fs.readFileSync(env.BUSYBOX) },
    ...["sh", "true", "head", "sha256sum", "gzip", "wc", "echo"].map((a) => ({ name: "bin/" + a, link: "busybox" })),
    { name: "bin/prog", mode: 0o755, data: fs.readFileSync(prog) },
    { name: "init", mode: 0o755, data: INIT },
  ]);
}

// calls mark(name) for every "@name" line; resolves at "@end"
function marks(t0) {
  const times = { }, out = [];
  let line = "", last = t0, end;
  const done = new Promise((resolve) => { end = resolve; });
  const byte = (b) => {
    if (b === 13) return;
    if (b !== 10) { line += String.fromCharCode(b); return; }
    if (line[0] === "@") {
      const now = performance.now();
      times[line.slice(1)] = now - last; last = now;
      if (line === "@end") end();
    }
    else out.push(line);
    line = "";
  };
  return { times, out, byte, done };
}

async function wasm(initrd) {
  const { boot } = await import("../host/kernel.mjs");
  const v86 = fs.readFileSync(path.join(v86dir, "build/v86-user.wasm")), vmlinux = fs.readFileSync(path.join(dist, "vmlinux.wasm"));
  const t0 = performance.now();
  const m = marks(t0);
  const vm = await boot({ v86, vmlinux, initrd, memory: MEMORY, cmdline: "console=hvc0 quiet", write: (bytes) => bytes.forEach(m.byte) });
  await Promise.race([m.done, vm.done.then((how) => { throw new Error("the kernel ended: " + how + "\n" + m.out.join("\n")); })]);
  return { times: m.times, out: m.out, stats: vm.stats };
}

async function full(initrd) {
  const { V86 } = await import(path.join(v86dir, "build/libv86.mjs"));
  const { bootKernel } = await import("../../web/src/kernelboot.js");
  const kernel = new Uint8Array(fs.readFileSync(env.VMLINUX));
  const t0 = performance.now();
  const m = marks(t0);
  const e = new V86({
    wasm_path: path.join(v86dir, "build/v86.wasm"), memory_size: MEMORY, autostart: false,
    disable_keyboard: true, disable_mouse: true, disable_speaker: true, vga_memory_size: 256 << 10,
  });
  e.add_listener("serial0-output-byte", m.byte);
  await new Promise((r) => e.add_listener("emulator-loaded", r));
  bootKernel(e.v86.cpu, { kernel, initrd, cmdline: "console=ttyS0 quiet loglevel=3" });
  e.run();
  await m.done;
  await e.destroy();
  return { times: m.times, out: m.out };
}

const cpu = () => { const u = process.cpuUsage(); return (u.user + u.system) / 1000; };

if (process.argv[2] === "one") {
  const r = await (process.argv[3] === "wasm" ? wasm : full)(initramfs());
  console.log(JSON.stringify({ ...r, cpu: cpu() }));
  process.exit(0);
}

const rounds = Number(process.argv[2] ?? 5);
const all = { wasm: [], v86: [] };
for (let i = 0; i < rounds; i++) {
  for (const side of ["wasm", "v86"]) {
    const r = JSON.parse(execFileSync(process.execPath, [import.meta.filename, "one", side], { encoding: "utf8", maxBuffer: 1 << 26 }));
    all[side].push(r);
    if (i === 0) console.error(side, r.out.join(" | "));
  }
}
const median = (a) => a.slice().sort((x, y) => x - y)[a.length >> 1];
const med = (side, k) => median(all[side].map((r) => k === "cpu" ? r.cpu : r.times[k]));
const row = (name, k, unit = (ms) => ms.toFixed(0) + " ms") =>
  console.log(`| ${name} | ${unit(med("v86", k))} | ${unit(med("wasm", k))} | ${(med("v86", k) / med("wasm", k)).toFixed(1)}x |`);
console.log(`medians of ${rounds} alternating rounds, Node.js ${process.version}\n`);
console.log("| | pod VM (v86, i386 kernel) | wasm kernel | |\n|---|---|---|---|");
row("start of the VM to the first line of /init", "boot");
row(`getpid x ${N.getpid}, per call`, "getpid", (ms) => (ms * 1e6 / N.getpid).toFixed(0) + " ns");
row(`fork + exec + wait of /bin/true x ${N.fork}, per round`, "fork", (ms) => (ms * 1e3 / N.fork).toFixed(0) + " us");
row(`prog work ${N.work} (JIT code, memory accesses)`, "work");
row("shell loop to 20000", "shloop");
row("sha256sum of 4 MB through a pipe", "sha256");
row("gzip of 2 MB through pipes", "gzip");
row("CPU time of the process, all of it", "cpu");
