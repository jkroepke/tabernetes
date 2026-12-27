#!/usr/bin/env node
// The kernel and the CPU in small steps, with an initramfs of a static busybox and
// user/kbench.c. Node.js 24+.
//
//   bench.mjs [rounds] [dist ...]   alternating rounds in new processes, prints medians
//   bench.mjs one <dist>            one run, prints JSON
//
// dist: a directory with vmlinux.wasm and a64-cpu.wasm (default WASMKERNEL_DIST or ../dist);
// several are compared.
//
// BUSYBOX          static linux/arm64 busybox
// ZIG              the cross compiler of kbench.c (default "python3 -m ziglang")
// BENCH_KERNEL=1  only the steps that measure the kernel
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { cpio } from "../host/cpio.mjs";

const here = import.meta.dirname;
const env = process.env;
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

function initramfs() {
  const prog = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "wkbench-")), "kbench");
  const [zig, ...args] = (env.ZIG || "python3 -m ziglang").split(" ");
  execFileSync(zig, [...args, "cc", "-target", "aarch64-linux-musl", "-O2", "-static", "-s",
    "-o", prog, path.join(here, "user/kbench.c")], { stdio: ["ignore", "ignore", "inherit"] });
  return cpio([
    ...["bin", "dev", "proc", "sys", "tmp"].map((name) => ({ name, dir: true })),
    { name: "dev/console", dev: [5, 1] },
    { name: "dev/null", dev: [1, 3], mode: 0o666 },
    { name: "bin/busybox", mode: 0o755, data: fs.readFileSync(env.BUSYBOX) },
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

async function run(dist) {
  const { boot } = await import("../host/kernel.mjs");
  const read = (f) => fs.readFileSync(path.join(dist, f));
  const initrd = initramfs(), files = { cpu: read("a64-cpu.wasm"), vmlinux: read("vmlinux.wasm") };
  const m = marks(performance.now());
  const vm = await boot({ ...files, initrd, memory: MEMORY, cmdline: "console=hvc0 quiet", write: (bytes) => bytes.forEach(m.byte) });
  await Promise.race([m.done, vm.done.then((how) => { throw new Error("the kernel ended: " + how + "\n" + m.out.join("\n")); })]);
  return { times: m.times, out: m.out, stats: vm.stats };
}

const cpu = () => { const u = process.cpuUsage(); return (u.user + u.system) / 1000; };

if (process.argv[2] === "one") {
  const r = await run(process.argv[3]);
  console.log(JSON.stringify({ ...r, cpu: cpu() }));
  process.exit(0);
}

const rounds = Number(process.argv[2] ?? 5);
const use = process.argv.length > 3 ? process.argv.slice(3) : [env.WASMKERNEL_DIST ?? path.join(here, "../dist")];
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
const row = (name, k, unit = ms) => {
  // BENCH_KERNEL=1 leaves steps out
  if (med(use[0], k) !== undefined) console.log(`| ${name} | ${use.map((s) => unit(med(s, k))).join(" | ")} |`);
};
console.log(`medians of ${rounds} alternating rounds, Node.js ${process.version}\n`);
console.log(`| | ${use.map((s) => path.basename(s)).join(" | ")} |\n|---|${use.map(() => "---|").join("")}`);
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
