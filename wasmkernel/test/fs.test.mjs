// The root file system of a pod, checked from inside by user/fstest.c: on tabfs
// (host/tabfs.mjs) and on 9p as the reference, with the same image; both must see the same
// tree of the image. Skipped without its files:
//   FSTEST   zig cc -target aarch64-linux-musl -static -O2 user/fstest.c
//   INIT     vm/init of tabernetes for linux/arm64
//   IMAGES   directory with the images of test/pull.sh (nginx)
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { boot } from "../host/kernel.mjs";
import { loadImage, rootTree, tabfsRoot } from "./image.mjs";
import { startPod, podConfig, podFiles, PATH } from "./pod.mjs";

const env = process.env;
const dist = env.WASMKERNEL_DIST ?? path.join(import.meta.dirname, "../dist");
const skip = ["FSTEST", "INIT", "IMAGES"].filter((n) => !env[n]).map((n) => n + " is not set").join(", ") || false;
const lib = skip ? null : await import(path.join(dist, "v86-host.mjs"));

async function run(mount, read) {
  const kernel = { cpu: await WebAssembly.compile(fs.readFileSync(path.join(dist, "a64-cpu.wasm"))), vmlinux: await WebAssembly.compile(fs.readFileSync(path.join(dist, "vmlinux.wasm"))) };
  const image = loadImage(path.join(env.IMAGES, "nginx"), { read });
  const conf = podConfig({ args: ["/fstest.bin/init", "/etc", "/usr/lib", "/usr/sbin", "/var"], env: [PATH] });
  const extra = { ...podFiles(conf), "fstest.bin/init": fs.readFileSync(env.FSTEST) };
  let o;
  if (mount === "tabfs") o = { tabfs: tabfsRoot(image, extra, 8 * 2 ** 30) };
  else {
    const { tree, storage } = rootTree(image, extra);
    o = { fs: new lib.FS(storage) };
    o.fs.load_from_json(tree.v86());
  }
  const pod = await startPod({ boot, kernel, init: fs.readFileSync(env.INIT), lib, memory: 192 << 20, cmdline: "console=hvc0 loglevel=4", ...o });
  await pod.go();
  const exit = await pod.wait("exit", (l) => l.startsWith("exit 0 ") || l.startsWith("halt "), 110000);
  const out = pod.console();
  pod.vm.halt();
  return { exit, out, stats: pod.stats, image: out.match(/^image (\w+ \d+)/m)?.[1], ok: [...out.matchAll(/^ok (\w+)/gm)].map((m) => m[1]) };
}

const CHECKS = ["new_file", "image_file", "truncate_sparse", "links", "rename_open", "dirs", "shared_mmap", "exec_file", "direct", "notify", "locks", "specials", "df", "big"];
let reference;

test("9p: the reference", { skip, timeout: 120000 }, async () => {
  const r = await run("9p");
  reference = r.image;
  assert.match(r.out, /fstest (done|FAILED)/, r.out.slice(-3000));
  // what 9p of v86 does not do stays visible in the output, but is no failure of this test
  console.log(r.out.split("\n").filter((l) => /^(FAIL|image|statfs|fstest)/.test(l)).join("\n"));
  assert.ok(r.image);
});

for (const read of ["sync", "async"]) {
  test(`tabfs, layer reads ${read}`, { skip, timeout: 120000 }, async () => {
    const r = await run("tabfs", read);
    assert.equal(r.exit, "exit 0 0", r.out.slice(-3000));
    assert.doesNotMatch(r.out, /FAIL|WARNING|BUG:|Call Trace/, r.out.slice(-3000));
    assert.deepEqual(r.ok, CHECKS);
    assert.match(r.out, /statfs: 8192 MiB/);
    if (reference) assert.equal(r.image, reference, "the tree of the image as 9p shows it");
    assert.equal(r.stats.p9.requests, 0);
    assert.ok(r.stats.tabfs.stores > 1000 && r.stats.tabfs.loads > 1000, JSON.stringify(r.stats.tabfs));
    if (read === "async") assert.ok(r.stats.tabfs.later > 10);
    console.log(r.out.split("\n").filter((l) => /^(image|statfs|fstest)/.test(l)).join("\n"), JSON.stringify(r.stats.tabfs));
  });
}
