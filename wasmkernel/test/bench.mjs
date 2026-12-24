#!/usr/bin/env node
// The wasm kernel (64-bit, linux/arm64 user programs on a64-cpu.wasm) against the pod VM of
// today (the i386 kernel of tabernetes in full-system v86) and against the first wasm kernel
// (wasm32, linux/386 user programs on v86), with the same initramfs: a static busybox and
// user/kbench.c. Node.js 24+.
//
//   bench.mjs [rounds]              alternating rounds in new processes, prints medians
//   bench.mjs one a64|i386|v86      one run, prints JSON
//
// BUSYBOX          static linux/arm64 busybox
// BUSYBOX_386      static linux/386 busybox (for i386 and v86)
// WASMKERNEL_DIST  directory with vmlinux.wasm and a64-cpu.wasm (default ../dist)
// I386_DIST        directory with the vmlinux.wasm of the i386 kernel (side i386)
// V86_DIR          checkout of jkroepke/v86 with build/v86.wasm, build/libv86.mjs, build/v86-user.wasm
// VMLINUX          vmlinux of a tabernetes release (vm/vmlinux of tabernetes.tar.gz; side v86)
// ZIG              the cross compiler of kbench.c (default "python3 -m ziglang")
// BENCH_KERNEL=1  only the steps that measure the kernel (one side: print JSON and compare by hand)
// A side without its files is left out.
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
const N = { getpid: 1_000_000, fork: 300, fault: 102_400, pipe: 20_000, mmap: 100_000, work: 30_000_000 };

// every step ends with a line "@name" that the host timestamps
const INIT = `#!/bin/sh
echo @boot
/bin/kbench getpid ${N.getpid}
echo @getpid
/bin/kbench fork ${N.fork}
echo @fork
/bin/kbench fault ${N.fault}
echo @fault
/bin/kbench pipe ${N.pipe}
echo @pipe
/bin/kbench mmap ${N.mmap}
echo @mmap
${env.BENCH_KERNEL ? "exec echo @end" : ""}
/bin/kbench work ${N.work}
echo @work
i=0; while [ $i -lt 20000 ]; do i=$((i+1)); done
echo @shloop
head -c 4000000 /bin/busybox | sha256sum
echo @sha256
head -c 2000000 /bin/busybox | gzip | wc -c
echo @gzip
echo @end
`;

function initramfs(arch) {
  const prog = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "wkbench-")), "kbench");
  const [zig, ...args] = (env.ZIG || "python3 -m ziglang").split(" ");
  execFileSync(zig, [...args, "cc", "-target", arch === "arm64" ? "aarch64-linux-musl" : "x86-linux-musl", "-O2", "-static", "-s",
    "-o", prog, path.join(here, "user/kbench.c")], { stdio: ["ignore", "ignore", "inherit"] });
  return cpio([
    ...["bin", "dev", "proc", "sys", "tmp"].map((name) => ({ name, dir: true })),
    { name: "dev/console", dev: [5, 1] },
    { name: "dev/null", dev: [1, 3], mode: 0o666 },
    { name: "bin/busybox", mode: 0o755, data: fs.readFileSync(arch === "arm64" ? env.BUSYBOX : env.BUSYBOX_386) },
    ...["sh", "true", "head", "sha256sum", "gzip", "wc", "echo"].map((a) => ({ name: "bin/" + a, link: "busybox" })),
    { name: "bin/kbench", mode: 0o755, data: fs.readFileSync(prog) },
    { name: "init", mode: 0o755, data: INIT },
  ]);
}

// takes the time of every "@name" line; resolves at "@end"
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

async function kernel(o, m) {
  const vm = await o.boot({ ...o.files, initrd: o.initrd, memory: MEMORY, cmdline: "console=hvc0 quiet", write: (bytes) => bytes.forEach(m.byte) });
  await Promise.race([m.done, vm.done.then((how) => { throw new Error("the kernel ended: " + how + "\n" + m.out.join("\n")); })]);
  return { times: m.times, out: m.out, stats: vm.stats };
}

const sides = {
  a64: {
    name: "wasm kernel, arm64", have: () => env.BUSYBOX && fs.existsSync(path.join(dist, "a64-cpu.wasm")),
    async run() {
      const { boot } = await import("../host/kernel.mjs");
      const files = { cpu: fs.readFileSync(path.join(dist, "a64-cpu.wasm")), vmlinux: fs.readFileSync(path.join(dist, "vmlinux.wasm")) };
      const initrd = initramfs("arm64");
      return kernel({ boot, files, initrd }, marks(performance.now()));
    },
  },
  i386: {
    name: "wasm kernel, i386", have: () => env.BUSYBOX_386 && env.I386_DIST && v86dir,
    async run() {
      const { boot } = await import("../host/kernel-i386.mjs");
      const files = { v86: fs.readFileSync(path.join(v86dir, "build/v86-user.wasm")), vmlinux: fs.readFileSync(path.join(env.I386_DIST, "vmlinux.wasm")) };
      const initrd = initramfs("386");
      return kernel({ boot, files, initrd }, marks(performance.now()));
    },
  },
  v86: {
    name: "pod VM (v86, i386 kernel)", have: () => env.BUSYBOX_386 && env.VMLINUX && v86dir,
    async run() {
      const { V86 } = await import(path.join(v86dir, "build/libv86.mjs"));
      const { bootKernel } = await import("../../web/src/kernelboot.js");
      const kernel = new Uint8Array(fs.readFileSync(env.VMLINUX));
      const initrd = initramfs("386");
      const m = marks(performance.now());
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
    },
  },
};

const cpu = () => { const u = process.cpuUsage(); return (u.user + u.system) / 1000; };

if (process.argv[2] === "one") {
  const r = await sides[process.argv[3]].run();
  console.log(JSON.stringify({ ...r, cpu: cpu() }));
  process.exit(0);
}

const rounds = Number(process.argv[2] ?? 5);
const use = Object.keys(sides).filter((s) => sides[s].have());
const all = Object.fromEntries(use.map((s) => [s, []]));
for (let i = 0; i < rounds; i++) {
  for (const side of use) {
    const r = JSON.parse(execFileSync(process.execPath, [import.meta.filename, "one", side], { encoding: "utf8", maxBuffer: 1 << 26 }));
    all[side].push(r);
    if (i === 0) console.error(side, r.out.join(" | "));
  }
}
const median = (a) => a.slice().sort((x, y) => x - y)[a.length >> 1];
const med = (side, k) => median(all[side].map((r) => k === "cpu" ? r.cpu : r.times[k]));
const ms = (v) => v.toFixed(0) + " ms";
const per = (n, unit, f) => (v) => (v * f / n).toFixed(unit === "ns" ? 0 : 1) + " " + unit;
const row = (name, k, unit = ms) => console.log(`| ${name} | ${use.map((s) => unit(med(s, k))).join(" | ")} |`);
console.log(`medians of ${rounds} alternating rounds, Node.js ${process.version}\n`);
console.log(`| | ${use.map((s) => sides[s].name).join(" | ")} |\n|---|${use.map(() => "---|").join("")}`);
row("start to the first line of `/init`", "boot");
row(`\`getpid\` x ${N.getpid}, per call`, "getpid", per(N.getpid, "ns", 1e6));
row(`fork + exec + wait of \`/bin/true\` x ${N.fork}, per round`, "fork", per(N.fork, "us", 1e3));
row(`page faults on new anonymous memory x ${N.fault}, per fault`, "fault", per(N.fault, "ns", 1e6));
row(`pipe ping-pong of two processes x ${N.pipe}, per round trip`, "pipe", per(N.pipe, "us", 1e3));
row(`mmap + munmap x ${N.mmap}, per pair`, "mmap", per(N.mmap, "ns", 1e6));
row(`user code with memory accesses (kbench work ${N.work})`, "work");
row("shell loop to 20000", "shloop");
row("`sha256sum` of 4 MB through a pipe", "sha256");
row("`gzip` of 2 MB through pipes", "gzip");
row("CPU time of the process, all of it", "cpu");
