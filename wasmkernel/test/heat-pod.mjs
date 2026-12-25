#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// One pod in Node.js with a CPU built with `--features prof,dbg`, sampled by heat.mjs: which
// pages of code ran over time, in the interpreter or in a module. Writes run.json, the second
// record of browser/charts.mjs.
//
//   heat-pod.mjs <workload> <directory>     CPU: the prof build; IMAGES, INIT, BIN, MEM (MiB), WASMKERNEL_DIST
//
// In Node.js because a module of the prof build has a memory of its own, and Chromium allows
// only about 125 memories in a process: there, the pages after that stay in the interpreter.
import fs from "node:fs";
import path from "node:path";
import { loadImage, tabfsRoot } from "./image.mjs";
import { startPod, podConfig, podFiles } from "./pod.mjs";
import { workloads } from "./workloads.mjs";
import { install } from "./heat.mjs";

const env = process.env, dist = env.WASMKERNEL_DIST ?? path.join(import.meta.dirname, "../dist");
const [workload, dir] = process.argv.slice(2);
const [imageName, wl] = workloads[workload];
const conf = podConfig(wl), extra = { ...podFiles(conf) };
for (const [p, name] of Object.entries(wl.files ?? {})) extra[p] = fs.readFileSync(path.join(env.BIN, name));
const kernel = { cpu: await WebAssembly.compile(fs.readFileSync(env.CPU)), vmlinux: await WebAssembly.compile(fs.readFileSync(path.join(dist, "vmlinux.wasm"))) };
const heat = install();
const pod = await startPod({ kernel, init: fs.readFileSync(env.INIT), tabfs: tabfsRoot(loadImage(path.join(env.IMAGES, imageName), {}), extra), memory: Number(env.MEM ?? 256) << 20 });
await pod.go();
const go = performance.timeOrigin + pod.times.go;
if (wl.http) await pod.http(wl.http);
else if (wl.until) {
  const until = new RegExp(wl.until);
  while (!until.test(pod.console())) {
    if (pod.control.some((l) => l.startsWith("exit ") || l.startsWith("halt "))) throw new Error(pod.console().slice(-2000));
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
else await pod.wait("exit", (l) => l.startsWith("exit 0 ") || l.startsWith("halt "), 1800000);
const done = performance.timeOrigin + performance.now();
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, "run.json"), JSON.stringify({ wl: workload, epoch: 0, at: { go, done }, result: { rounds: [{ heat: heat.finish() }] } }));
console.log(`${workload}: ${(done - go).toFixed(0)} ms after "go", ${pod.vm.stats.modules} modules -> ${dir}`);
process.exit(0);
