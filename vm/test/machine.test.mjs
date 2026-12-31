// A Machine (../api/machine.ts) on the kernel: its volumes with storage that is slow, full, or broken, and its devices.
// Skipped without its files:
//   INIT     the init of tabernetes
//   IMAGES   directory with the images of test/pull.sh (busybox)
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { Machine } from "../api/machine.ts";
import { openVolume } from "../api/volume.ts";
import { loadImage, tabfsRoot } from "./image.mjs";
import { copy, handles } from "./memfile.mjs";
import { cpus, dist } from "./smp.mjs";

const env = process.env;
const skip = ["INIT", "IMAGES"].filter((n) => !env[n]).map((n) => n + " is not set").join(", ") || (cpus > 0 && "the machine has one CPU here") || false;

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// a machine whose container has the volume h at /vol and runs the script
async function start(h, script, onVolumeError) {
  const read = (f) => fs.readFileSync(f);
  const machine = new Machine({ modules: { kernel: read(path.join(dist, "vmlinux.wasm")), cpu: read(path.join(dist, "a64-cpu.wasm")), init: read(env.INIT) }, memory: 128 << 20, onVolumeError });
  machine.configure({ hostname: "test", volumes: { vol: { store: { open: async () => h } } } });
  await machine.openVolumes();
  const image = loadImage(path.join(env.IMAGES, "busybox"), {});
  const layers = tabfsRoot(image, {}).mounts[0].slice(1).reverse().map(({ index, blob }) => ({ index: { size: index.length, into: (dest) => dest.set(index) }, blob }));
  let text = "", seen = () => {};
  const container = machine.create({ image: { config: image.config, layers }, args: ["sh", "-c", script], mounts: [{ volume: "vol", path: "/vol" }], onOutput: (b) => { text += new TextDecoder().decode(b); seen(); } });
  await machine.boot();
  const exited = new Promise((resolve) => (container.options.onExit = (code) => resolve(code)));
  void container.start();
  /** waits until the container has said that, and tells all it said */
  const output = (re) => new Promise((resolve) => { seen = () => { if (re.test(text)) resolve(text); }; seen(); });
  return { machine, container, exited, output };
}

test("machine: the last write-back of slow storage is complete", { skip, timeout: 60000 }, async () => {
  const h = handles(), write = h.data.write;
  let slow = false;
  // at least 192 writes of 256 KiB
  h.data.write = function (...a) { if (slow) sleep(20); return write.apply(this, a); };
  // programs that go on: the timers of the host get a turn before the sync of init is done
  const { machine, output } = await start(h, "dd if=/dev/zero of=/vol/big bs=1M count=48 2>/dev/null; echo end > /vol/end; echo written; for i in 1 2; do while :; do :; done & done; wait");
  await output(/written/);
  slow = true;
  const t = performance.now();
  await machine.sync();
  const ms = performance.now() - t;
  machine.close();
  assert.ok(ms > 3000, `the storage was slow: ${ms} ms`);
  const { files } = openVolume(h);
  assert.deepEqual([files.get("big")?.size, files.get("end")?.size], [48 << 20, 4]);
});

test("machine: storage that was full for a while", { skip, timeout: 60000 }, async (t) => {
  t.mock.method(console, "warn", () => {});
  const h = handles();
  h.data.limit = 1 << 20;
  const told = [];
  const { machine, container, exited, output } = await start(h, "head -c 3000000 /dev/urandom > /vol/a; echo written; exec sleep 1000", (volume, e) => told.push([volume, e.message]));
  await output(/written/);
  await assert.rejects(machine.sync(), /takes no more data/);
  await assert.rejects(machine.sync(), /takes no more data/);
  assert.deepEqual([told.length, told[0][0]], [1, "vol"], "once a minute");
  assert.match(told[0][1], /takes no more data/);
  assert.equal(openVolume(copy(h)).files.has("a"), false, "the disk keeps the last tree that it could take");
  h.data.limit = Infinity;
  container.kill(9);
  await exited;
  await machine.sync();
  machine.close();
  const { files, blob } = openVolume(h), a = files.get("a"), data = new Uint8Array(a.size);
  blob.readInto(a.offset, data);
  assert.equal(data.length, 3000000);
  assert.ok(data.subarray(-1000).some((x) => x), "the pages that waited in memory are there");
});

test("machine: a volume whose index cannot be read stays as it is", { skip }, async () => {
  const h = handles();
  for (const f of [h.data, ...h.index]) f.write(new Uint8Array(5000).fill(7), { at: 0 });
  const before = copy(h);
  let closed = 0;
  for (const f of [h.data, ...h.index]) f.close = () => closed++;
  await assert.rejects(start(h, "true"), { message: "the volume has no index that can be read", volume: "vol" });
  assert.equal(closed, 3);
  assert.deepEqual([h.data, ...h.index].map((f) => f.size), [before.data, ...before.index].map((f) => f.size));
});

test("machine: the kernel has Web Crypto for kernel TLS", { skip }, async () => {
  const { machine, output } = await start(handles(), "grep -A 4 gcm-aes-webcrypto /proc/crypto; echo end");
  try { assert.match(await output(/end/), /^priority +: 400$/m); } finally { machine.close(); }
});

// as the agent of a node does it (node/agent/csi.go): the mount is in the namespace of the container only
test("machine: a volume that a program mounts by itself", { skip, timeout: 60000 }, async () => {
  const h = handles(), late = handles(), store = { open: async () => late };
  let closed = 0;
  for (const f of [late.data, ...late.index]) f.close = () => closed++;
  const files = (x) => [...openVolume(copy(x)).files].filter(([p]) => p).map(([p, f]) => `${p}:${f.size}`).sort();
  const { machine, container, output } = await start(h, "mkdir /m; echo up; sleep 1000");
  const run = async (script) => {
    const p = await container.exec(["sh", "-c", script]);
    let out = "";
    p.listen((_, b) => { out += new TextDecoder().decode(b); });
    return [(await p.exited), out];
  };
  await output(/up/);
  const first = await machine.attach("late", store, { container: 0, path: "/m" });
  assert.deepEqual(await run(`mount -t tabfs -o index=${first},export v /m && echo one > /m/a`), [0, ""]);
  await machine.sync();
  assert.deepEqual(files(late), ["a:4"], "a sync of the machine saves it");
  assert.deepEqual(await run("echo two > /m/b; umount /m"), [0, ""]);
  assert.deepEqual(files(late), ["a:4", "b:4"], "and its unmount");
  machine.detach(first);
  assert.equal(closed, 3);
  await machine.sync(); // without it
  const second = await machine.attach("late", store, { container: 0, path: "/m" });
  assert.notEqual(second, first);
  assert.deepEqual(await run(`mount -t tabfs -o index=${second},export v /m; cat /m/a /m/b`), [0, "one\ntwo\n"]);
  assert.deepEqual(await run("umount /m"), [0, ""]);
  machine.detach(second);
  assert.equal(closed, 6);
  // A volume that nobody wants any more goes away under its mount
  const third = await machine.attach("late", store, { container: 0, path: "/m" });
  assert.deepEqual(await run(`mount -t tabfs -o index=${third},export v /m; cat /m/a`), [0, "one\n"]);
  machine.detach(third, true);
  assert.deepEqual(await run("echo four > /m/d; umount /m"), [0, ""]);
  assert.deepEqual(files(late), ["a:4", "b:4"]);
  machine.close();
});
