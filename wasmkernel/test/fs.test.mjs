// The root file system of a pod (tabfs, host/tabfs.mjs), checked from inside by user/fstest.c.
// Its tree of the image must be the one that tree.mjs merges from the layers. Skipped without its files:
//   FSTEST   zig cc -target aarch64-linux-musl -static -O2 user/fstest.c
//   INIT     the init of tabernetes
//   IMAGES   directory with the images of test/pull.sh (nginx)
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { Tree } from "./tree.mjs";
import { loadImage, tabfsRoot } from "./image.mjs";
import { startPod, podConfig, podFiles, PATH } from "./pod.mjs";
import { kernel as loadKernel } from "./smp.mjs";

const env = process.env;
const skip = ["FSTEST", "INIT", "IMAGES"].filter((n) => !env[n]).map((n) => n + " is not set").join(", ") || false;

const DIRS = ["/etc", "/usr/lib", "/usr/sbin", "/var"];

async function run(read) {
  const kernel = await loadKernel();
  const image = loadImage(path.join(env.IMAGES, "nginx"), { read });
  const conf = podConfig({ args: ["/fstest.bin/init", ...DIRS], env: [PATH] });
  const files = podFiles(conf);
  const pod = await startPod({ kernel, init: fs.readFileSync(env.INIT), memory: 192 << 20, cmdline: "console=hvc0 loglevel=4",
    tabfs: tabfsRoot(image, { ...files, "fstest.bin/init": fs.readFileSync(env.FSTEST) }, 8 * 2 ** 30) });
  await pod.go();
  const exit = await pod.wait("exit", (l) => l.startsWith("exit 0 ") || l.startsWith("halt "), 110000);
  const out = pod.console();
  pod.vm.halt();
  return { exit, out, stats: pod.stats, files, image: out.match(/^image (\w+ \d+)/m)?.[1], ok: [...out.matchAll(/^ok (\w+)/gm)].map((m) => m[1]) };
}

// what visit() of fstest.c computes, over the tree that tree.mjs makes: the sum of an FNV
// hash of every entry (path, mode, owner, time, link target, data)
async function reference(files) {
  const image = loadImage(path.join(env.IMAGES, "nginx"), {}), tree = new Tree(), enc = new TextEncoder();
  for (const [id, entries] of image.indexes) { tree.addLayer(id, entries); tree.layer++; }
  for (const [p, data] of Object.entries(files)) tree.set(p, { uid: 0, gid: 0, mtime: 0, mode: 0o100644, size: enc.encode(data).length, data: enc.encode(data) });
  let hi, lo, sum = 0n, n = 0;
  const mix = (b) => {
    for (let i = 0; i < b.length; i++) {
      const x = (lo ^ b[i]) >>> 0, l = x * 0x1b3; // the prime is 2^40 + 0x1b3
      hi = (hi * 0x1b3 + Math.floor(l / 2 ** 32) + ((x << 8) >>> 0)) >>> 0;
      lo = l >>> 0;
    }
  };
  const mixn = (v) => mix(new Uint8Array(new BigUint64Array([BigInt(v)]).buffer));
  for (const [p, e] of tree.files) {
    if (!DIRS.some((d) => ("/" + p + "/").startsWith(d + "/"))) continue;
    n++;
    [hi, lo] = [1469598103934665603n >> 32n, 1469598103934665603n & 0xffffffffn].map(Number);
    mix(enc.encode("/" + p));
    mixn(e.mode); mixn(e.uid); mixn(e.gid);
    if (!e.data) mixn(e.mtime);
    if (e.target !== undefined) mix(enc.encode(e.target));
    else if (e.size !== undefined) {
      mixn(e.size);
      const at = e.key?.lastIndexOf(":");
      mix(e.data ?? await image.layers.get(e.key.slice(0, at)).read(Number(e.key.slice(at + 1)), e.size));
    }
    sum += BigInt(hi) << 32n | BigInt(lo);
  }
  return `${BigInt.asUintN(64, sum).toString(16).padStart(16, "0")} ${n}`;
}

const CHECKS = ["new_file", "image_file", "truncate_sparse", "links", "rename_open", "dirs", "shared_mmap", "exec_file", "signal_and_page", "direct", "notify", "locks", "specials", "xattrs", "idmapped", "df", "big"];

for (const read of ["sync", "async"]) {
  test(`tabfs, layer reads ${read}`, { skip, timeout: 120000 }, async () => {
    const r = await run(read);
    assert.equal(r.exit, "exit 0 0", r.out.slice(-3000));
    assert.doesNotMatch(r.out, /FAIL|WARNING|BUG:|Call Trace/, r.out.slice(-3000));
    assert.deepEqual(r.ok, CHECKS);
    assert.match(r.out, /statfs: 8192 MiB/);
    assert.equal(r.image, await reference(r.files), "the tree of the image as tree.mjs merges it");
    assert.ok(r.stats.tabfs.stores > 1000 && r.stats.tabfs.loads > 1000, JSON.stringify(r.stats.tabfs));
    if (read === "async") assert.ok(r.stats.tabfs.later > 10);
    console.log(r.out.split("\n").filter((l) => /^(image|statfs|fstest)/.test(l)).join("\n"), JSON.stringify(r.stats.tabfs));
  });
}

// What the page needs beside the root: layers with many whiteouts, a file of the image with
// names in two directories, one with capabilities, and a volume whose tree the kernel hands over at a sync.
test("tabfs: whiteouts, hard links, capabilities, the tree of a volume", { skip, timeout: 120000 }, async () => {
  const { layerIndex, filesIndex } = await import("../host/tabfs.mjs");
  const kernel = await loadKernel();
  const image = loadImage(path.join(env.IMAGES, "nginx"), {});
  const data = new TextEncoder().encode("original\n");
  const lower = [["wh/", "5", 0o755, 0, 0, 1, 0, 0, ""], ["hl1/", "5", 0o755, 0, 0, 1, 0, 0, ""], ["hl2/", "5", 0o755, 0, 0, 1, 0, 0, ""],
    ["hl1/a", "0", 0o644, 0, 0, 1, data.length, 0, ""], ["hl2/b", "1", 0o644, 0, 0, 1, 0, 0, "hl1/a"]];
  // a link that comes before its file in the index, a second name of a symlink
  lower.push(["deep/er/", "5", 0o755, 0, 0, 1, 0, 0, ""], ["deep/er/f", "0", 0o644, 0, 0, 1, data.length, 0, ""], ["deep/s", "2", 0o777, 0, 0, 1, 0, 0, "er/f"],
    ["name", "1", 0o644, 0, 0, 1, 0, 0, "deep/er/f"], ["name-s", "1", 0o777, 0, 0, 1, 0, 0, "deep/s"], ["again/", "5", 0o755, 0, 0, 1, 0, 0, ""], ["again/old", "0", 0o644, 0, 0, 1, data.length, 0, ""]);
  // rm -r again && mkdir again in one layer
  const upper = [[".wh.again", "0", 0o644, 0, 0, 1, 0, 0, ""], ["again/", "5", 0o755, 0, 0, 1, 0, 0, ""], ["again/new", "0", 0o644, 0, 0, 1, data.length, 0, ""]];
  for (let i = 0; i < 400; i++) {
    lower.push([`wh/f${i}`, "0", 0o644, 0, 0, 1, data.length, 0, ""]);
    if (i !== 333) upper.push([`wh/.wh.f${i}`, "0", 0o644, 0, 0, 1, 0, 0, ""]);
  }
  // a layer over 4 GiB: offsets that are negative as i32, and ones that need the high word
  const far = [3 * 2 ** 30, 5 * 2 ** 30].map((offset, i) => ({ offset, text: `far ${i}\n` }));
  const huge = far.map(({ offset, text }, i) => [`far${i}`, "0", 0o644, 0, 0, 1, text.length, offset, ""]);
  const hugeBlob = { readInto(offset, dest) { dest.set(new TextEncoder().encode(far.find((f) => f.offset === offset).text)); return dest.length; } };
  // the same program with cap_net_raw=ep and without
  const [catLayer, catEntry] = [...image.indexes].flatMap(([id, entries]) => entries.filter(([p]) => /^(\.\/)?usr\/bin\/cat$/.test(p)).map((e) => [id, e]))[0];
  const cat = await image.layers.get(catLayer).read(catEntry[7], catEntry[6]);
  const capable = ["0100000200200000000000000000000000000000", undefined].map((caps, i) => [`cap${i}`, "0", 0o755, 0, 0, 1, cat.length, 0, "", caps]);
  const script = [
    "for i in 0 1; do echo cap$i=$(setpriv --reuid 1000 --regid 1000 --clear-groups /cap$i /proc/self/status | grep CapEff); done",
    "cat /far0 /far1",
    "echo wh=$(ls /wh | tr '\\n' ' ')",
    "echo names=$([ /name -ef /deep/er/f ] && stat -c %h /name) $(readlink /name-s) $(ls /again)",
    // changed through one name, which is gone before the other is looked at
    "echo changed > /hl1/a; chmod 600 /hl1/a; rm /hl1/a; echo hl=$(cat /hl2/b) $(stat -c %a:%h /hl2/b)",
    "cd /vol; mkdir -p d/e; echo data > d/e/f; ln -s d/e/f l; chmod 640 d/e/f; chown 7:8 d; rm old; mv x y; printf XY | dd of=keep bs=1 seek=5000 conv=notrunc 2>/dev/null; ln y y2",
    "grep ' /vol ' /proc/mounts; sync; echo synced; sleep 1; rm -r d; sync; echo again",
  ].join("\n");
  const conf = podConfig({ args: ["/bin/sh", "-c", script], env: [PATH] });
  conf.fs = [{ path: "/vol", options: "index=1,export" }];
  const root = tabfsRoot(image, podFiles(conf));
  root.mounts[0].splice(1, 0, { index: layerIndex(upper), blob: { data } }, { index: layerIndex(lower), blob: { data } }, { index: layerIndex(huge), blob: hugeBlob },
    { index: layerIndex(capable), blob: { data: cat } });
  const keep = new Uint8Array(10000).fill(113);
  root.mounts.push([filesIndex({ "": { mode: 0o040770, uid: 5, gid: 6 }, old: { mode: 0o100644, data: "o" }, x: { mode: 0o100600, uid: 3, data: "xx" }, keep: { mode: 0o100644, data: keep } })]);
  const exported = [];
  const pod = await startPod({ kernel, init: fs.readFileSync(env.INIT), memory: 192 << 20, cmdline: "console=hvc0 loglevel=4",
    tabfs: { ...root, // the data is read at once: a file that is deleted later takes its pages along
      onExport: (id, entries) => exported.push({ id, entries, changed: new Set(pod.tabfs.changed), data: new Map(entries.filter((e) => (e.mode & 0o170000) === 0o100000).map((e) => [e.path, pod.tabfs.file(e)])) }) } });
  await pod.go();
  await pod.wait("exit", (l) => l.startsWith("exit 0 ") || l.startsWith("halt "), 110000);
  const out = pod.console();
  assert.match(out, /^wh=f333\r?$/m, out.slice(-2000));
  assert.match(out, /^names=2 er\/f new\r?$/m, out.slice(-2000));
  assert.match(out, /^cap0=CapEff: 0{12}2000\r?\ncap1=CapEff: 0{16}\r?$/m, out.slice(-2000));
  assert.match(out, /^far 0\r?\nfar 1\r?$/m, out.slice(-2000));
  assert.match(out, /^hl=changed 600:1\r?$/m, out.slice(-2000));
  assert.match(out, /overlay \/vol tabfs rw,relatime,index=1,export/, out.slice(-2000));
  assert.match(out, /^again\r?$/m, out.slice(-2000));
  assert.equal(exported.length, 2);
  const [first, second] = exported;
  assert.equal(first.id, 1);
  const tree = (x) => Object.fromEntries(x.entries.map((e) => [e.path, e]));
  const t = tree(first);
  assert.deepEqual(Object.keys(t).sort(), ["", "d", "d/e", "d/e/f", "keep", "l", "y", "y2"]);
  assert.deepEqual([t[""].mode, t[""].uid, t[""].gid], [0o040770, 5, 6]);
  assert.deepEqual([t.d.mode & 0o7777, t.d.uid, t.d.gid], [0o755, 7, 8]);
  assert.deepEqual([t["d/e/f"].mode, t["d/e/f"].size], [0o100640, 5]);
  assert.equal(t.l.target, "d/e/f");
  assert.deepEqual([t.y.mode, t.y.uid, t.y.ino], [0o100600, 3, t.y2.ino]);
  const text = async (e) => new TextDecoder().decode(await first.data.get(e.path));
  assert.equal(await text(t["d/e/f"]), "data\n");
  assert.equal(await text(t.y), "xx");
  const k = await first.data.get("keep");
  assert.equal(k.length, 10000);
  assert.equal(new TextDecoder().decode(k.subarray(4998, 5004)), "qqXYqq");
  // the host knows which files were written: keep and the new one, not y
  assert.ok(first.changed.has(t.keep.ino) && first.changed.has(t["d/e/f"].ino) && !first.changed.has(t.y.ino));
  assert.deepEqual(Object.keys(tree(second)).sort(), ["", "keep", "l", "y", "y2"]);
  pod.vm.halt();
});
