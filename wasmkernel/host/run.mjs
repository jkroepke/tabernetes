#!/usr/bin/env node
// Boots the wasm kernel in Node.js 24+ with the terminal as its console.
//   run.mjs [--mem MiB] [--initrd file] [--no-jit] [--v86 file] [--vmlinux file] [--stats] [kernel command line]
import fs from "node:fs";
import { boot } from "./kernel.mjs";

const args = process.argv.slice(2);
const opt = { mem: 256, v86: "v86-user.wasm", vmlinux: "vmlinux.wasm", initrd: null, jit: true, stats: false };
while (args[0]?.startsWith("--")) {
  const a = args.shift().slice(2);
  if (a === "no-jit") opt.jit = false;
  else if (a === "stats") opt.stats = true;
  else opt[a] = args.shift();
}
const t0 = performance.now();
const vm = await boot({
  v86: fs.readFileSync(opt.v86), vmlinux: fs.readFileSync(opt.vmlinux),
  initrd: opt.initrd ? fs.readFileSync(opt.initrd) : undefined,
  memory: opt.mem << 20, jit: opt.jit,
  cmdline: args.join(" ") || "console=hvc0",
  write: (bytes) => fs.writeSync(1, bytes),
  trace: process.env.WK_TRACE ? (n, a) => fs.writeSync(2, `[${n} ${a.join(" ")}]\n`) : undefined,
  // idle without a timer: only input can go on
  idle: () => process.stdin.ref?.(),
});
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.on("data", (d) => vm.input(new Uint8Array(d)));
process.stdin.on("end", () => vm.input(new Uint8Array([4])));
let code = 0;
try {
  const how = await vm.done;
  if (how === 3) code = 1;
}
catch (e) {
  console.error(e);
  code = 2;
}
if (opt.stats) console.error(`\n${(performance.now() - t0).toFixed(0)} ms`, JSON.stringify(vm.stats),
  `${(new Uint32Array(vm.memory.buffer, 664, 1)[0] / 1e6).toFixed(1)}M user instructions`);
if (process.stdin.isTTY) process.stdin.setRawMode(false);
process.exit(code);
