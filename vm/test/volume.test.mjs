// A persistent volume (api/volume.mjs) without a kernel: the test plays the kernel (pages that
// are written back, truncates, the tree at a sync) over files in memory, ends the "tab" at any
// moment, and opens the volume again. What it then has must be the tree of the last commit.
import assert from "node:assert/strict";
import test from "node:test";
import { openVolume } from "../api/volume.mjs";
import { filesIndex, modes, nameOf } from "../host/tabfs.mjs";
import { copy, handles } from "./memfile.mjs";

const PAGE = 4096;

// The kernel of the test: the files of a mount, their inodes and which pages are in the store.
class Kernel {
  constructor(h) {
    this.vol = openVolume(h, { onWarn: (m) => (this.warned = m) });
    this.mem = new Uint8Array(64 * PAGE);
    this.files = new Map(); // path -> inode {ino, kind, mode, size, backed, offset, from, stored: Set, target}
    this.ino = 100;
    // what the kernel makes of the index of the mount
    const first = new Map();
    for (const [path, f] of this.vol.files) {
      const kind = f.mode & modes.S_IFMT;
      if (f.link !== undefined) { this.files.set(path, first.get(f.link)); continue; }
      const i = { ino: this.ino++, kind, mode: f.mode, uid: f.uid, gid: f.gid, mtime: f.mtime, size: f.size ?? 0, backed: f.size ?? 0, offset: f.offset ?? 0,
        from: kind === modes.S_IFREG ? this.vol.blob : undefined, stored: new Set(), target: f.target };
      first.set(path, i);
      this.files.set(path, i);
    }
    // the index must be one that tabfs takes
    filesIndex(this.vol.files);
  }

  create(path, mode = 0o100644) {
    const i = { ino: this.ino++, kind: mode & modes.S_IFMT, mode, uid: 1, gid: 2, mtime: 5, size: 0, backed: 0, offset: 0, stored: new Set() };
    this.files.set(path, i);
    return i;
  }

  // writes whole pages, as a writeback does: [page, byte that fills it]
  write(path, pages, size) {
    const i = this.files.get(path);
    const addrs = [], pgoffs = [];
    pages.forEach(([pgoff, fill], n) => {
      this.mem.fill(fill, n * PAGE, (n + 1) * PAGE);
      addrs.push(n * PAGE); pgoffs.push(pgoff);
      i.stored.add(pgoff);
    });
    i.size = Math.max(i.size, size ?? (Math.max(...pgoffs) + 1) * PAGE);
    i.mtime++;
    this.vol.store.puts(i.ino, this.mem, addrs, pgoffs, pages.length);
  }

  truncate(path, size) {
    const i = this.files.get(path);
    if (size < i.size) {
      i.backed = Math.min(i.backed, size);
      const from = Math.ceil(size / PAGE);
      for (const p of i.stored) if (p >= from) i.stored.delete(p);
      this.vol.store.cut(i.ino, from, i.from, i.offset);
    }
    i.size = size;
  }

  unlink(path, open) {
    const i = this.files.get(path);
    this.files.delete(path);
    if (![...this.files.values()].includes(i) && !open) this.evict(i);
  }

  evict(i) { this.vol.store.cut(i.ino, 0, i.from, i.offset); }

  // one page as a program reads it
  page(i, pgoff) {
    const out = new Uint8Array(PAGE), found = [0];
    if (i.stored.has(pgoff)) {
      this.vol.store.gets(i.ino, out, [0], [pgoff], 1, found);
      assert.ok(found[0], `page ${pgoff} of inode ${i.ino} is in the store`);
    } else if (pgoff * PAGE < i.backed) {
      const n = Math.min(PAGE, i.backed - pgoff * PAGE);
      this.vol.blob.readInto(i.offset + pgoff * PAGE, out.subarray(0, n));
    }
    return out;
  }

  // the tree with the first byte of every page of every file
  tree() {
    const t = {};
    for (const [path, i] of [...this.files].sort(([a], [b]) => (a < b ? -1 : 1))) {
      const e = { mode: i.mode, uid: i.uid, gid: i.gid, mtime: i.mtime };
      if (i.kind === modes.S_IFLNK) e.target = i.target;
      if (i.kind === modes.S_IFREG) {
        e.size = i.size;
        e.pages = [];
        for (let p = 0; p * PAGE < i.size; p++) {
          // behind the end of the file the kernel has zeroes
          const page = this.page(i, p).subarray(0, Math.min(PAGE, i.size - p * PAGE));
          assert.ok(page[0] === page[page.length - 1] && page[0] === page[page.length >> 1], `page ${p} of ${path} is one value`);
          e.pages.push(page[0]);
        }
        e.names = [...this.files].filter(([, x]) => x === i).length;
      }
      t[path] = e;
    }
    return t;
  }

  sync() {
    const entries = [];
    for (const [path, i] of this.files) entries.push({ path, ino: i.ino, mode: i.mode, uid: i.uid, gid: i.gid, mtime: i.mtime, size: i.size, from: i.from, offset: i.offset, backed: i.backed, target: i.target });
    return this.vol.commit(entries);
  }
}

test("volume: files, holes, links, and what a commit keeps", () => {
  const h = handles();
  let k = new Kernel(h);
  assert.deepEqual([...k.vol.files.keys()], [""]);
  k.create("d", 0o040750);
  k.create("d/a");
  k.write("d/a", [[0, 1], [1, 2], [2, 3]], 2 * PAGE + 10);
  k.create("sparse");
  k.write("sparse", [[5000, 9]]);
  k.create("empty");
  Object.assign(k.create("l", 0o120777), { target: "d/a" });
  k.files.set("d/b", k.files.get("d/a")); // a hard link
  assert.equal(k.sync(), true);
  assert.equal(k.sync(), false, "nothing changed");
  assert.equal(k.vol.stats.slots, 4);
  const want = k.tree();
  assert.deepEqual(want["d/a"], { mode: 0o100644, uid: 1, gid: 2, mtime: 6, size: 2 * PAGE + 10, pages: [1, 2, 3], names: 2 });
  assert.equal(want.sparse.pages.length, 5001);
  assert.equal(want.sparse.pages[4999], 0);

  k = new Kernel(copy(h));
  assert.deepEqual(k.tree(), want);
  assert.equal(k.files.get("d/a"), k.files.get("d/b"));
  // a page of the index on the disk is not overwritten: without a commit, the old tree stays
  const before = copy(h);
  k = new Kernel(h);
  k.write("d/a", [[1, 7]]);
  k.truncate("sparse", 10);
  k.unlink("empty");
  assert.equal(new Kernel(copy(h)).tree()["d/a"].pages[1], 2);
  assert.deepEqual(new Kernel(copy(h)).tree(), want);
  assert.deepEqual(before.index.map((f) => f.size), h.index.map((f) => f.size));
  k.sync();
  const after = new Kernel(copy(h)).tree();
  assert.deepEqual(after["d/a"].pages, [1, 7, 3]);
  assert.deepEqual(after.sparse.pages, [0]);
  assert.equal(after.empty, undefined);
  // the slot of the page that changed is free after the commit, and the next page takes it
  assert.equal(k.vol.stats.free, 2);
  k.write("d/a", [[1, 8]]);
  k.write("d/a", [[1, 9]]); // in place: no index names its slot yet
  assert.equal(k.vol.stats.free, 1);
  k.sync();
  assert.deepEqual(new Kernel(copy(h)).tree()["d/a"].pages, [1, 9, 3]);
});

test("volume: an index that was written in part", () => {
  const h = handles();
  const k = new Kernel(h);
  k.create("a");
  k.write("a", [[0, 1], [1, 1]]);
  k.sync();
  const first = new Kernel(copy(h)).tree();
  k.write("a", [[0, 2], [1, 2], [2, 2]]);
  k.sync();
  const second = new Kernel(copy(h)).tree();
  assert.deepEqual(second.a.pages, [2, 2, 2]);
  for (const cut of [0, 10, 40, 1]) {
    const broken = copy(h), newest = broken.index[k.vol.stats.generation % 2];
    if (cut === 1) newest.bytes[newest.size - 1] ^= 0xff; // a wrong byte
    else newest.size = cut;
    assert.deepEqual(new Kernel(broken).tree(), first, `the index cut at ${cut}`);
  }
  // both gone: an empty volume, and the data file starts again
  const none = copy(h);
  none.index.forEach((f) => (f.size = 0));
  const fresh = new Kernel(none);
  assert.deepEqual(Object.keys(fresh.tree()), [""]);
  assert.equal(none.data.size, 0);
  // both broken: that is no new volume, and its data stays
  const broken = copy(h);
  for (const f of broken.index) f.bytes[f.size - 1] ^= 0xff;
  assert.throws(() => openVolume(broken), /no index that can be read/);
  assert.equal(broken.data.size, h.data.size);
});

test("volume: a file that is deleted while it is open", () => {
  const h = handles();
  let k = new Kernel(h);
  k.create("a");
  k.write("a", [[0, 1], [1, 2]]);
  k.create("b");
  k.write("b", [[0, 3]]);
  k.sync();
  k = new Kernel(h);
  const a = k.files.get("a");
  k.sync();
  k.unlink("a", true);
  k.sync();
  // its slots are not free: the kernel still reads them
  for (let i = 0; i < 8; i++) { k.write("b", [[0, 10 + i]]); k.sync(); }
  assert.deepEqual([k.page(a, 0)[0], k.page(a, 1)[0]], [1, 2]);
  assert.ok(k.vol.stats.slots >= 3);
  k.evict(a);
  k.write("b", [[0, 30]]);
  k.sync();
  k.write("b", [[0, 31]]);
  k.sync();
  assert.equal(k.vol.stats.slots, 1, "the slots of the file went to others, and the end of the data file is cut");
  assert.deepEqual(new Kernel(copy(h)).tree().b.pages, [31]);
});

test("volume: the storage is full", () => {
  const h = handles();
  const k = new Kernel(h);
  k.create("a");
  k.write("a", [[0, 1]]);
  k.sync();
  h.data.limit = 2 * PAGE;
  k.write("a", [[0, 2], [1, 3], [2, 4]]);
  assert.match(k.warned, /takes no more data/);
  // the machine goes on with the pages in memory, the disk keeps the last tree
  assert.deepEqual(k.tree().a.pages, [2, 3, 4]);
  assert.throws(() => k.sync(), /takes no more data/);
  assert.deepEqual(new Kernel(copy(h)).tree().a.pages, [1]);
  h.data.limit = Infinity;
  k.write("a", [[1, 6]]);
  // there is room again: the pages that waited in memory go to the disk too
  assert.equal(k.sync(), true);
  assert.deepEqual(new Kernel(copy(h)).tree().a.pages, [2, 6, 4]);
});

test("volume: an index that is on the disk although its flush failed", () => {
  const root = { path: "", ino: 1, mode: modes.S_IFDIR | 0o777, uid: 0, gid: 0, mtime: 0, size: 0 };
  const tree = (...l) => [root, ...l.map(([path, ino]) => ({ ...root, path, ino, mode: modes.S_IFREG | 0o644, size: PAGE, offset: 0, backed: 0 }))];
  const page = (c) => new Uint8Array(PAGE).fill(c.charCodeAt(0));
  const read = (h) => {
    const { files, blob } = openVolume(copy(h)), data = new Uint8Array(PAGE);
    return [...files].filter(([, f]) => f.size).map(([path, f]) => { blob.readInto(f.offset, data); return path + String.fromCharCode(data[0]); }).join(" ");
  };
  for (const what of ["truncate", "flush"]) {
    const h = handles(), vol = openVolume(h);
    vol.store.put(2, 0, page("A"));
    vol.commit(tree(["a", 2]));
    vol.store.put(2, 0, page("B"));
    vol.store.put(3, 0, page("K"));
    const work = h.index[0][what];
    h.index[0][what] = () => { throw new Error("no answer from the disk"); };
    assert.throws(() => vol.commit(tree(["a", 2], ["key", 3])), /no answer/);
    h.index[0][what] = work;
    // what comes now must not go to the pages that this index names
    vol.store.cut(3, 0, undefined, 0);
    vol.store.put(4, 0, page("X"));
    vol.store.put(2, 0, page("C"));
    assert.equal(read(h), "aB keyK", what);
    vol.commit(tree(["a", 2], ["x", 4]));
    assert.equal(read(h), "aC xX", what);
    vol.store.cut(4, 0, undefined, 0);
    vol.store.put(2, 0, page("D"));
    vol.commit(tree(["a", 2]));
    vol.commit(tree());
    vol.commit(tree());
    assert.ok(vol.stats.slots - vol.stats.free <= 1, "the slots of the index that failed are free again");
  }
});

test("volume: names that are not UTF-8", () => {
  const h = handles(), k = new Kernel(h);
  const names = [[0xff], [0xfe], [0xc3, 0x28], [0x61, 0xe2, 0x82], [0xef, 0xbb, 0xbf, 0x61], [0x61], [0xc3, 0xa4], [0xf0, 0x9f, 0x90, 0xa7]].map((b) => nameOf(Uint8Array.from(b)));
  assert.equal(new Set(names).size, 8);
  assert.deepEqual(names.slice(5), ["a", "ä", "🐧"]);
  for (const [i, name] of names.entries()) { k.create(name); k.write(name, [[0, i + 1]]); }
  k.sync();
  const after = new Kernel(copy(h)).tree();
  assert.deepEqual(names.map((n) => after[n]?.pages), names.map((_, i) => [i + 1]));
});

// a small generator, so that a failure can be repeated by its seed
function random(seed) {
  let s = seed >>> 0;
  return (n) => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return Math.floor(s / 2 ** 32 * n); };
}

test("volume: random writes, truncates, deletes and ends of the tab", () => {
  for (let seed = 1; seed <= 16; seed++) {
    const rnd = random(seed);
    let h = handles(), k = new Kernel(h), committed = k.tree(), open = [];
    let n = 0;
    for (let step = 0; step < 400; step++) {
      const paths = [...k.files].filter(([, i]) => i.kind === modes.S_IFREG).map(([p]) => p);
      const path = paths[rnd(paths.length)];
      switch (paths.length ? rnd(13) : 0) {
        case 0: case 1: k.create(`f${n++}`); break;
        case 2: case 3: case 4: case 5: {
          const first = rnd(40), count = 1 + rnd(12), fill = 1 + rnd(250);
          const pages = rnd(4) ? Array.from({ length: count }, (_, i) => [first + i, fill]) : Array.from({ length: count }, () => [rnd(60), fill]);
          k.write(path, [...new Map(pages)].map(([p, f]) => [p, f]));
          break;
        }
        case 6: k.truncate(path, rnd(4) ? rnd(50) * PAGE : 0); break;
        case 7: { const keep = !rnd(3); const i = k.files.get(path); k.unlink(path, keep); if (keep && ![...k.files.values()].includes(i)) open.push(i); break; }
        case 8: if (!k.files.has(`${path}.l`)) k.files.set(`${path}.l`, k.files.get(path)); break;
        case 9: if (open.length) k.evict(open.splice(rnd(open.length), 1)[0]); break;
        case 10: {
          // when the storage is full, it keeps the tree that it has
          try {
            if (k.sync()) committed = k.tree();
          } catch (e) {
            assert.match(e.message, /takes no more data/);
          }
          break;
        }
        case 12: h.data.limit = h.data.limit === Infinity ? h.data.size : Infinity; break;
        case 11: {
          // the tab ends: what the files of the volume have now is all there is
          if (rnd(3)) break;
          // files that are open and deleted are read to their end first
          for (const i of open) for (let p = 0; p * PAGE < i.size; p++) k.page(i, p);
          h = copy(h);
          k = new Kernel(h);
          open = [];
          assert.deepEqual(k.tree(), committed, `seed ${seed}, step ${step}`);
          break;
        }
      }
      // the machine reads what it wrote, whatever the index has
      if (step % 50 === 49) k.tree();
    }
    h.data.limit = Infinity;
    k.sync();
    const last = k.tree();
    assert.deepEqual(new Kernel(copy(h)).tree(), last, `seed ${seed}, at the end`);
    // no slot is lost: all files deleted, the data file is empty after two commits
    for (const p of [...k.files.keys()]) if (p) k.unlink(p);
    for (const i of open) k.evict(i);
    k.sync();
    k.create("x");
    k.sync();
    assert.equal(k.vol.stats.slots, 0, `seed ${seed}: slots that nothing names`);
  }
});

// ---- with the kernel ----
// Skipped without INIT (the init of tabernetes), IMAGES (a directory with the images of
// test/pull.sh: nginx) and FSX (user/fsx.c), and with a kernel of before tabfs_put.

const env = process.env;
const skip = ["INIT", "IMAGES", "FSX"].filter((n) => !env[n]).map((n) => n + " is not set").join(", ") || false;

// one pod with the volume at /vol that runs a script, or a program with args: what it printed
async function pod(h, script, { sync = true, args, files = {}, memory = 96, onCommit = () => {} } = {}) {
  const fs = await import("node:fs"), path = await import("node:path");
  const { loadImage } = await import("./image.mjs");
  const { startPod, podConfig, podFiles, tabfsRoot, PATH } = await import("./pod.mjs");
  const kernel = await (await import("./smp.mjs")).kernel();
  if (!WebAssembly.Module.imports(kernel.vmlinux).some((i) => i.name === "tabfs_put")) return null;
  const vol = openVolume(h);
  const conf = podConfig({ args: args ?? ["/bin/sh", "-c", `cd /vol\n${script}\n${sync ? "sync\n" : ""}echo finished`], env: [PATH] });
  conf.fs = [{ path: "/vol", options: "index=1,export" }];
  const root = tabfsRoot(loadImage(path.join(env.IMAGES, "nginx"), {}), { ...podFiles(conf), ...files });
  root.mounts.push([{ index: filesIndex(vol.files).index, blob: vol.blob }]);
  const p = await startPod({ kernel, init: fs.readFileSync(env.INIT), memory: memory << 20, cmdline: "console=hvc0 loglevel=4",
    tabfs: { ...root, stores: [undefined, vol.store], onExport: (id, entries) => { vol.commit(entries); onCommit(); } } });
  await p.go();
  await p.wait("exit", (l) => l.startsWith("exit ") || l.startsWith("halt "), 110000);
  const out = p.console().replace(/\r/g, "");
  p.vm.halt();
  assert.match(out, args ? /^GOOD$/m : /^finished$/m, out.slice(-3000));
  assert.doesNotMatch(out, /WARNING|BUG:|Call Trace/, out.slice(-3000));
  return { out, stats: { ...vol.stats }, tabfs: p.stats.tabfs };
}

const sums = (out) => out.split("\n").filter((l) => /^([0-9a-f]{32}|stat) /.test(l)).join("\n");
const LIST = "md5sum big sparse d/small d/link l zero; stat -c 'stat %n %s %a %u:%g %h %Y' big sparse d/small d/link zero; stat -c 'stat %n %a %u:%g %Y' d .; readlink l";

test("volume: on the kernel, over three pods", { skip, timeout: 300000 }, async (t) => {
  const h = handles();
  // more data than the pod has memory: the kernel writes back and reads again while it works
  const first = await pod(h, [
    "mkdir d; chown 7:8 d; chmod 750 d",
    "dd if=/dev/urandom of=big bs=1M count=120 2>/dev/null",
    "echo small > d/small; ln d/small d/link; ln -s d/small l; : > zero; chmod 600 zero",
    "printf end | dd of=sparse bs=1 seek=50000000 2>/dev/null",
    "touch -d @1700000000 big d/small",
    LIST,
  ].join("\n"));
  if (!first) return t.skip("the kernel has no tabfs_put");
  assert.equal(sums(first.out).split("\n").length, 13, first.out.slice(-2000));
  assert.ok(first.stats.slots >= 120 * 256 && first.stats.slots < 122 * 256, JSON.stringify(first.stats));
  assert.ok(h.data.flushes > 0);

  // a new pod reads the same, and changes it; the tab ends before a sync of the last writes
  const afterFirst = copy(h);
  const second = await pod(copy(h), LIST);
  assert.equal(sums(second.out), sums(first.out));
  // about 1300 to 3100, and up to 4700 with four CPUs on a busy computer; page by page it would be 30000
  assert.ok(second.stats.reads > 100 && second.stats.reads < 8000, `whole runs are read: ${JSON.stringify(second.stats)}`);

  const third = await pod(h, [
    "dd if=/dev/urandom of=big bs=4096 seek=1000 count=3 conv=notrunc 2>/dev/null",
    "dd if=/dev/urandom of=big bs=1M seek=119 count=3 conv=notrunc 2>/dev/null",
    "truncate -s 1000 sparse; echo more >> d/link; rm zero; : > zero; mv l l2; ln -s big l",
    "touch -d @1700000001 big d/small",
    LIST, "sync",
    "echo lost > d/small; rm big",
  ].join("\n"), { sync: false });
  assert.notEqual(sums(third.out), sums(first.out));
  const fourth = await pod(copy(h), `${LIST}; cat d/small; readlink l2; rm -r /vol/*; sync; sleep 1; echo x > /vol/x`);
  assert.equal(sums(fourth.out), sums(third.out), "what the last sync had");
  assert.match(fourth.out, /^small\nmore\nd\/small$/m);
  // the slots of the pages that changed are used again
  assert.ok(third.stats.slots < 126 * 256, JSON.stringify(third.stats));
  assert.equal(fourth.stats.slots, 1, JSON.stringify(fourth.stats));
  // and the files of the first pod are still what they were
  assert.equal(sums((await pod(afterFirst, LIST)).out), sums(first.out));
});

test("volume: what is cut off does not come back, and names that are not UTF-8", { skip, timeout: 60000 }, async (t) => {
  const h = handles();
  const first = await pod(h, "head -c 20000 /dev/zero | tr '\\0' x > a; cp a b; cp a c; cp a d");
  if (!first) return t.skip("the kernel has no tabfs_put");
  const look = "for f in a b c d; do echo $f $(tr -d '\\0' < $f | wc -c) $(stat -c %s $f); done; ls -b | tr '\\n' ' '; echo";
  const second = await pod(h, ["truncate -s 5000 a b c; truncate -s 20000 a; echo -n end >> b; truncate -s 5000 d; sync",
    "touch $(printf '\\377') $(printf '\\376') $(printf '\\303\\050') ä", look].join("\n"));
  const third = await pod(h, `${look}; truncate -s 20000 c d; ${look}`);
  const lines = (out) => out.split("\n").filter((l) => /^[a-d] /.test(l));
  assert.deepEqual(lines(second.out).slice(0, 5), ["a 5000 20000", "b 5003 5003", "c 5000 5000", "d 5000 5000", lines(second.out)[4]]);
  assert.equal(lines(second.out)[4].trim().split(" ").length, 8);
  assert.deepEqual(lines(third.out), [...lines(second.out), "a 5000 20000", "b 5003 5003", "c 5000 20000", "d 5000 20000", lines(second.out)[4]]);
});

test("volume: many files, without a large block of free memory", { skip, timeout: 60000 }, async (t) => {
  const h = handles();
  const r = await pod(h, ["echo v1 > a; sync; dd if=/dev/zero of=/tmp/x bs=1M count=128 2>/dev/null; mkdir m; cd m",
    "awk 'BEGIN { for (i = 0; i < 8000; i++) { f = \"some-module-file-name-\" i \".js\"; printf \"x\" > f; close(f) } }'",
    "cd ..; echo v2 > a; sync -f a && echo saved"].join("\n"), { memory: 64 });
  if (!r) return t.skip("the kernel has no tabfs_put");
  assert.match(r.out, /^saved$/m);
  const { files, blob } = openVolume(h), a = new Uint8Array(PAGE);
  blob.readInto(files.get("a").offset, a);
  assert.deepEqual([files.size, new TextDecoder().decode(a.subarray(0, 3))], [8003, "v2\n"]);
});

test("volume: bytes behind the end of a file that an older kernel saved", { skip, timeout: 60000 }, async (t) => {
  const h = handles(), vol = openVolume(h), root = { path: "", ino: 1, mode: modes.S_IFDIR | 0o777, uid: 0, gid: 0, mtime: 0, size: 0 };
  const names = ["a", "b", "c"];
  for (const i of names.keys()) vol.store.puts(50 + i, new Uint8Array(2 * PAGE).fill(120), [0, PAGE], [0, 1], 2);
  vol.commit([root, ...names.map((path, i) => ({ ...root, path, ino: 50 + i, mode: modes.S_IFREG | 0o644, size: 5000, offset: 0, backed: 0 }))]);
  const look = "for f in a b c; do echo $f $(tr -d '\\0' < $f | wc -c) $(stat -c %s $f); done";
  const lines = (out) => out.split("\n").filter((l) => /^[a-c] /.test(l));
  // it grows with a truncate, with a write behind its end, and with one at its end
  const first = await pod(h, `truncate -s 20000 a; printf end | dd of=b bs=1 seek=8500 conv=notrunc 2>/dev/null; printf end >> c; ${look}`);
  if (!first) return t.skip("the kernel has no tabfs_put");
  assert.deepEqual(lines(first.out), ["a 5000 20000", "b 5003 8503", "c 5003 5003"]);
  assert.deepEqual(lines((await pod(h, look)).out), lines(first.out), "in the next pod");
});

test("volume: it is saved when a program unmounts it", { skip, timeout: 60000 }, async (t) => {
  const h = handles();
  // a mount of its own: init has the one at /vol, too
  const r = await pod(h, "mkdir /m; mount -t tabfs -o index=1,export vol /m && echo one > /m/a && umount /m && echo unmounted", { sync: false });
  if (!r) return t.skip("the kernel has no tabfs_put");
  assert.match(r.out, /^unmounted$/m);
  assert.equal(openVolume(h).files.get("a")?.size, 4);
});

// the files of a volume that a new tab would open now, as fsx prints them
function fsxState(h) {
  const { files, blob } = openVolume(copy(h)), all = [...files].filter(([, f]) => (f.mode & modes.S_IFMT) === modes.S_IFREG);
  const target = ([path, f]) => (f.link === undefined ? path : target([f.link, files.get(f.link)])), names = Map.groupBy(all, target);
  return all.map((e) => {
    const f = files.get(target(e)), data = new Uint8Array(f.size);
    for (let at = 0; at < f.size; at += 64 * PAGE) blob.readInto(f.offset + at, data.subarray(at, at + 64 * PAGE));
    let hi = 0x14650fb0, lo = 0x739d0383; // FNV-1a in two halves: the prime is 2^40 + 0x1b3
    for (const b of data) {
      const x = (lo ^ b) >>> 0, l = x * 0x1b3;
      hi = (hi * 0x1b3 + Math.floor(l / 2 ** 32) + ((x << 8) >>> 0)) >>> 0;
      lo = l >>> 0;
    }
    return `${e[0]}=${f.size}:${[hi, lo].map((n) => n.toString(16).padStart(8, "0")).join("")}:${names.get(target(e)).length}`;
  }).sort();
}

const fsx = async (...args) => ({ args: ["/fsx.bin/init", ...args.map(String)], files: { "fsx.bin/init": (await import("node:fs")).readFileSync(env.FSX) }, memory: 64 });

for (const seed of [1, 2, 3, 4]) {
  test(`volume: random operations of a program, seed ${seed}`, { skip, timeout: 120000 }, async (t) => {
    // the root file system, whose pages are in memory
    if (!await pod(handles(), "", await fsx("/files", seed, 4000))) return t.skip("the kernel has no tabfs_put");
    // and a volume over three pods: what each sync leaves on the disk
    const h = handles();
    for (let round = 0; round < 3; round++) {
      const states = [];
      const { out } = await pod(h, "", { ...await fsx("/vol", seed * 10 + round, 1500), onCommit: () => states.push(fsxState(h)) });
      const want = out.split("\n").filter((l) => l.startsWith("STATE")).map((l) => l.split(" ").slice(1).sort());
      assert.ok(want.length > 0);
      assert.deepEqual(states.slice(0, want.length), want);
    }
  });
}

test("volume: a sync while programs write and rename", { skip, timeout: 120000 }, async (t) => {
  const h = handles(), wrong = [];
  let commits = 0;
  const look = () => {
    if (!commits++) return; // the files are not there yet
    const { files, blob } = openVolume(copy(h));
    const read = (path) => { const f = files.get(path), b = new Uint8Array(f?.size ?? 0); if (b.length) blob.readInto(f.offset, b); return b; };
    const moved = [...files.keys()].filter((p) => /^d\d+\/f/.test(p)).map((p) => p.split("/")[1]);
    // every second file moves by a link and an unlink, and one at a time may have two names then
    const twice = moved.filter((f, i) => moved.indexOf(f) !== i);
    if (new Set(moved).size !== 40 || twice.length > 1 || twice.some((f) => f.slice(1) % 2 === 0)) wrong.push(`commit ${commits}: ${new Set(moved).size} of 40 files that move, twice: ${twice}`);
    const whole = read("whole");
    if (files.has("whole") && (whole.length !== 5000 || whole.some((b) => b !== whole[0]))) wrong.push(`commit ${commits}: ${whole.length} bytes of the file that is replaced`);
    // the numbers 1, 2, 3 ... with 64 bits
    const log = new Uint32Array(read("log").buffer), [head = 0] = new Uint32Array(read("head").buffer);
    let good = 0;
    while (good < log.length / 2 && log[good * 2] === good + 1 && !log[good * 2 + 1]) good++;
    if (good < log.length / 2) wrong.push(`commit ${commits}: ${good} good numbers of ${log.length / 2} in the log`);
    if (head > good) wrong.push(`commit ${commits}: ${head} numbers were counted, and the log has ${good}`);
  };
  if (!await pod(h, "", { ...await fsx("/vol", "busy", 60), onCommit: look })) return t.skip("the kernel has no tabfs_put");
  assert.ok(commits > 50);
  assert.deepEqual(wrong, []);
});
