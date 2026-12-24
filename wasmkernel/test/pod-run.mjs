#!/usr/bin/env node
// Starts an image (test/pull.sh) as a pod on the wasm kernel and prints what it took.
//   pod-run.mjs <image dir> [--http port] [--mtu n] [--log] [-- command...]
// INIT: vm/init of tabernetes (linux/386); V86_DIR, WASMKERNEL_DIST as in bench.mjs;
// V86_SRC=1: the 9p server and the network from the sources of V86_DIR, not from the bundle
import fs from "node:fs";
import path from "node:path";
import { v86lib } from "../host/v86.mjs";
import { loadImage, rootTree } from "./image.mjs";
import { boot } from "../host/kernel-i386.mjs";
import { startPod, podConfig, podFiles, PATH } from "./pod.mjs";

const env = process.env, here = import.meta.dirname;
const dist = env.WASMKERNEL_DIST ?? path.join(here, "../dist");
const argv = process.argv.slice(2);
const dir = argv.shift();
const opt = { http: 0, log: false, mtu: undefined };
let args = null;
while (argv.length) {
  const a = argv.shift();
  if (a === "--") { args = argv.splice(0); break; }
  if (a === "--log") opt.log = true;
  else opt[a.slice(2)] = Number(argv.shift());
}
// the bundle of build.sh, or the sources of a checkout (with their debug code)
const bundle = path.join(dist, "v86-host.mjs");
const lib = !env.V86_SRC && fs.existsSync(bundle) ? await import(bundle) : await v86lib(env.V86_DIR);
const image = loadImage(dir, { read: env.READ });
args ??= [...(image.config.Entrypoint ?? []), ...(image.config.Cmd ?? [])];
const conf = podConfig({ args, env: image.config.Env ?? [PATH], cwd: image.config.WorkingDir || "/" });
const { tree, storage } = rootTree(image, podFiles(conf));
const fs9p = new lib.FS(storage);
fs9p.load_from_json(tree.v86());
const t0 = performance.now();
const pod = await startPod({
  boot, kernel: { v86: fs.readFileSync(path.join(dist, "v86-user.wasm")), vmlinux: fs.readFileSync(path.join(dist, "vmlinux.wasm")) },
  init: fs.readFileSync(env.INIT), lib, fs: fs9p, mtu: opt.mtu, cmdline: env.CMDLINE,
  log: opt.log ? (text) => fs.writeSync(1, text) : undefined,
});
await pod.go();
const out = { ready: pod.times.ready, started: pod.times.started };
if (opt.http) {
  out.status = await pod.http(opt.http);
  out.http = performance.now() - pod.times.go;
} else {
  out.exit = await pod.wait("exit", (l) => l.startsWith("exit 0 ") || l.startsWith("halt "), 600000);
  out.done = performance.now() - pod.times.go;
}
out.total = performance.now() - t0;
for (const k of Object.keys(out)) if (typeof out[k] === "number") out[k] = Math.round(out[k] * 10) / 10;
console.log(JSON.stringify({ ...out, p9: pod.stats.p9, net: pod.stats.net, layers: image.stats, kernel: pod.vm.stats }));
if (!opt.log && !opt.http) process.stdout.write(pod.console());
process.exit(0);
