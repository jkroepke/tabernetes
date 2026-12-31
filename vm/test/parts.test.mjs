// Layers in parts (api/parts.ts) over a file system in memory, with a mirror that breaks.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import zlib from "node:zlib";
import { indexFile, openStore, TarIndex } from "../api/layers.ts";
import { formatParts, linkBusy, Loader, parseParts, partBlob, tellFirst } from "../api/parts.ts";

const sha = (b) => "sha256:" + createHash("sha256").update(b).digest("hex");

// OPFS as far as the store needs it
class Handle {
  constructor(file) { this.file = file; }
  getSize() { return this.file.data.length; }
  truncate(n) { const d = new Uint8Array(n); d.set(this.file.data.subarray(0, n)); this.file.data = d; }
  write(b, { at = 0 } = {}) {
    if (at + b.length > this.getSize()) this.truncate(at + b.length);
    this.file.data.set(b, at);
    return b.length;
  }
  read(b, { at = 0 } = {}) { const d = this.file.data.subarray(at, at + b.length); b.set(d); return d.length; }
  close() { this.file.open.delete(this); }
}
class FileSystemFileHandle {
  constructor() { this.data = new Uint8Array(0); this.open = new Set(); }
  async getFile() { return new Blob([this.data]); }
  async createSyncAccessHandle({ mode = "readwrite" } = {}) {
    if ([...this.open].some((h) => mode === "readwrite" || h.mode !== mode)) throw new DOMException("in use", "NoModificationAllowedError");
    const h = new Handle(this);
    h.mode = mode;
    this.open.add(h);
    return h;
  }
}
class Directory {
  files = new Map();
  async getDirectoryHandle() { return this; }
  async getFileHandle(name, { create } = {}) {
    if (!this.files.has(name)) { if (!create) throw new DOMException(name, "NotFoundError"); this.files.set(name, new FileSystemFileHandle()); }
    return this.files.get(name);
  }
  async removeEntry(name) { if (!this.files.delete(name)) throw new DOMException(name, "NotFoundError"); }
}
function locks() {
  const tails = new Map();
  return { async request(name, o, fn = o) {
    const before = tails.get(name), { promise, resolve } = Promise.withResolvers();
    tails.set(name, promise);
    await before;
    try { return await fn({}); } finally { resolve(); }
  } };
}

// A tar of files with random data, and a gzip file of it that can be read from every full flush:
// there the bits end with a byte and nothing refers to what was before.
function layer(files = 24, size = 40000) {
  const parts = [], names = [];
  for (let i = 0; i < files; i++) {
    const h = Buffer.alloc(512), data = Buffer.alloc(size + i);
    for (let j = 0; j < data.length; j++) data[j] = (j * (i + 7)) >> 3;
    h.write(`file${i}`, 0); h.write("0000644\0", 100); h.write("0000000\0", 108); h.write("0000000\0", 116);
    h.write(data.length.toString(8).padStart(11, "0") + "\0", 124); h.write("00000000000\0", 136); h.write("0", 156);
    names.push(h);
    parts.push(h, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  names.push(Buffer.alloc(512));
  parts.push(Buffer.alloc(1024));
  const tar = Buffer.concat(parts), blobs = [Buffer.from([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 3])], places = [];
  let at = 10;
  for (let out = 0; out < tar.length; out += 100000) {
    places.push([out, at, at, 0, 0, 0, 3, 2]); // the tail: an empty last block
    const b = zlib.deflateRawSync(tar.subarray(out, out + 100000), { finishFlush: zlib.constants.Z_FULL_FLUSH });
    blobs.push(b);
    at += b.length;
  }
  blobs.push(Buffer.from([3, 0]));
  places.push([tar.length, at + 2, at + 2, 0, 0, 0, 0, 0]);
  const blob = Buffer.concat(blobs), head = zlib.gzipSync(Buffer.concat([Buffer.from(JSON.stringify({ version: 1, size: tar.length, places }) + "\n"), ...names]));
  return { tar, blob, head, places, digest: sha(blob), diffID: sha(tar) };
}

async function setup(t) {
  const dir = new Directory(), old = ["navigator", "FileSystemFileHandle"].map((n) => [n, Object.getOwnPropertyDescriptor(globalThis, n)]);
  const set = (n, value) => Object.defineProperty(globalThis, n, { configurable: true, value });
  set("navigator", { storage: { getDirectory: async () => dir }, locks: locks() });
  set("FileSystemFileHandle", FileSystemFileHandle);
  // readers and loaders end with their worker: here an open channel would keep the process
  const { BroadcastChannel } = globalThis, channels = [];
  globalThis.BroadcastChannel = class extends BroadcastChannel { constructor(name) { super(name); channels.push(this); } };
  const { warn, error } = console, said = [];
  console.warn = console.error = (...a) => said.push(a.join(" "));
  t.after(() => {
    console.warn = warn; console.error = error;
    globalThis.BroadcastChannel = BroadcastChannel;
    for (const c of channels) c.close();
    for (const [n, d] of old) if (d) Object.defineProperty(globalThis, n, d); else delete globalThis[n];
  });
  return { dir, store: await openStore({ directory: `t${Math.random()}` }), said };
}

// answers what the mirror has; hook may change an answer. first is the list of the parts that the
// pods before read first, without it the index service does not know such lists
const mirror = (l, hook = () => undefined, first = undefined) => {
  const asked = [];
  const get = async (kind, path, range, signal) => {
    if (path.endsWith("/first")) return new Response(first ?? "", { status: first === undefined ? 404 : 200 });
    asked.push([kind, range]);
    const other = await hook(kind, range, asked.length, signal);
    if (other) return other;
    if (kind === "index") return new Response(l.head);
    const [, from, to] = range.match(/^bytes=(\d+)-(\d+)$/).map(Number);
    return new Response(l.blob.subarray(from, to + 1), { status: 206 });
  };
  return { get, asked };
};
const name = (l) => l.digest.replace(":", "-");
const until = async (test) => { for (let i = 0; !test(); i++) { assert.ok(i < 500, "it does not happen"); await new Promise((r) => setTimeout(r, 10)); } };

test("a reader gets what it asks for first, then the layer is one of the store", async (t) => {
  const { dir, store } = await setup(t), l = layer(), m = mirror(l), reading = partBlob(store, l.digest);
  const loaded = new Loader(store, m.get).load(l.digest, Promise.resolve(l.diffID)), { index, blob } = await reading;
  assert.ok(index.size > 0);
  assert.equal(blob.has(700000, 5000), false);
  assert.deepEqual(Buffer.from(await blob.read(700000, 5000)), l.tar.subarray(700000, 705000));
  assert.equal(await loaded, true);
  await until(() => blob.has(0, l.tar.length));
  const all = new Uint8Array(l.tar.length);
  assert.equal(blob.readInto(0, all), all.length);
  assert.equal(sha(all), l.diffID);
  assert.deepEqual([...dir.files.keys()].map((n) => n.split(".")[1]).sort(), ["tabfs", "tar"]);
  assert.ok(await store.index(l.digest));
  assert.equal(dir.files.get(name(l) + ".tar").open.size, 1); // the read-only one of the reader
  // the next pod has nothing to load
  const again = partBlob(store, l.digest), n = m.asked.length;
  await new Loader(store, m.get).load(l.digest, Promise.resolve(l.diffID));
  assert.equal(await again, null);
  assert.equal(m.asked.length, n);
});

test("an index that was left without its tar", async (t) => {
  for (const version of [2, 3]) {
    const { dir, store } = await setup(t), l = layer(), names = new TarIndex(), stop = Promise.withResolvers();
    names.push(l.tar);
    const index = indexFile({ entries: names.entries, size: l.tar.length });
    new DataView(index.buffer).setUint32(4, version, true);
    (await dir.getFileHandle(name(l) + ".tabfs", { create: true })).data = index;
    (await dir.getFileHandle(name(l) + ".tar", { create: true })).data = new Uint8Array(l.tar.subarray(0, 4096));
    assert.equal(await store.index(l.digest), null);
    // the tab closes when a part is there: the tar has its full size, and is no whole layer
    const first = mirror(l, async (kind, range, n) => (n > 2 ? stop.promise : undefined));
    void new Loader(store, first.get).load(l.digest, Promise.resolve(l.diffID));
    await until(() => first.asked.length > 2);
    assert.equal(dir.files.get(name(l) + ".tar").data.length, l.tar.length);
    assert.equal(await store.index(l.digest), null, `version ${version}`);
    // also with an index that an older release left there
    dir.files.delete(name(l) + ".tabfs");
    new DataView(index.buffer).setUint32(4, 2, true);
    (await dir.getFileHandle(name(l) + ".tabfs", { create: true })).data = index;
    assert.equal(await store.index(l.digest), null);
  }
});

test("no index: the pull takes the whole layer", async (t) => {
  const { store } = await setup(t), l = layer(), reading = partBlob(store, l.digest);
  const { get } = mirror(l, () => new Response("", { status: 404 }));
  assert.equal(await new Loader(store, get).load(l.digest, Promise.resolve(l.diffID)), false);
  assert.equal(await reading, null);
});

test("no room for the layer: the pull takes the whole one, and says so", async (t) => {
  const { dir, store, said } = await setup(t), l = layer(), tar = await dir.getFileHandle(name(l) + ".tar", { create: true });
  const open = tar.createSyncAccessHandle.bind(tar), full = () => { throw new DOMException("No space available", "QuotaExceededError"); };
  tar.createSyncAccessHandle = async (o) => Object.assign(await open(o), { truncate: full });
  const reading = partBlob(store, l.digest);
  assert.equal(await new Loader(store, mirror(l).get).load(l.digest, Promise.resolve(l.diffID)), false);
  assert.equal(await reading, null);
  assert.match(said.join(), /No space available/);
  await open(); // nobody has the file open anymore
});

test("a mirror that breaks is a slow disk", async (t) => {
  const { store, said } = await setup(t), l = layer(8), reading = partBlob(store, l.digest);
  const { get } = mirror(l, (kind, range, n) => { if (kind === "blobs" && n < 4) { if (n === 2) throw new TypeError("Failed to fetch"); return new Response("", { status: 503 }); } });
  const loaded = new Loader(store, get).load(l.digest, Promise.resolve(l.diffID));
  const { blob } = await reading;
  assert.deepEqual(Buffer.from(await blob.read(5000, 100)), l.tar.subarray(5000, 5100));
  assert.equal(await loaded, true);
  assert.ok(said.length >= 1);
});

test("a wrong index does not stay", async (t) => {
  const { dir, store, said } = await setup(t), l = layer(8), reading = partBlob(store, l.digest);
  await new Loader(store, mirror(l).get).load(l.digest, Promise.resolve(sha("other")));
  await reading;
  assert.match(said.join(), /unpacks to/);
  assert.equal(await store.index(l.digest), null);
  assert.equal(dir.files.get(name(l) + ".parts").data.length, 0);
  // the next pull does not ask for the index
  const m = mirror(l);
  assert.equal(await new Loader(store, m.get).load(l.digest, Promise.resolve(l.diffID)), false);
  assert.equal(m.asked.length, 0);
});

test("a place that is wrong: the layer comes from its start", async (t) => {
  const { store } = await setup(t), l = layer(8), reading = partBlob(store, l.digest);
  l.places[2][1] += 3; // inside of a block
  const lines = zlib.gunzipSync(l.head);
  l.head = zlib.gzipSync(Buffer.concat([Buffer.from(JSON.stringify({ version: 1, size: l.tar.length, places: l.places }) + "\n"), lines.subarray(lines.indexOf(10) + 1)]));
  const loaded = new Loader(store, mirror(l).get).load(l.digest, Promise.resolve(l.diffID));
  const { blob } = await reading;
  void blob.read(210000, 10);
  assert.equal(await loaded, true);
});

test("the mirror deleted the index that a page kept", async (t) => {
  for (const again of [true, false]) await t.test(again ? "and makes it again" : "for good", async (t) => {
    const { store } = await setup(t), l = layer(), reading = partBlob(store, l.digest);
    const empty = Uint8Array.of(0, 0, 0, 255, 255); // a block without data, as the prelude of all places but the first
    l.places.slice(1, -1).forEach((p) => { p[4] = empty.length; });
    const lines = zlib.gunzipSync(l.head);
    l.head = zlib.gzipSync(Buffer.concat([Buffer.from(JSON.stringify({ version: 1, size: l.tar.length, places: l.places }) + "\n"), lines.subarray(lines.indexOf(10) + 1)]));
    let gone = 0, wholes = 0;
    const m = mirror(l, (kind, range) => {
      if (kind === "blobs") { if (range === `bytes=10-${l.blob.length - 1}`) wholes++; return undefined; }
      if (!range) return undefined; // the head
      return again && gone > 1 ? new Response(empty, { status: 206 }) : (gone++, new Response("", { status: 404 }));
    });
    const loaded = new Loader(store, m.get).load(l.digest, Promise.resolve(l.diffID)), { blob } = await reading;
    const reads = await Promise.all([900000, 300000].map((at) => blob.read(at, 5000)));
    assert.deepEqual(reads.map((b) => Buffer.from(b)), [900000, 300000].map((at) => l.tar.subarray(at, at + 5000)));
    assert.equal(await loaded, true);
    assert.equal(wholes, again ? 0 : 1);
  });
});

test("the next loader goes on where one ended", async (t) => {
  const { dir, store } = await setup(t), l = layer(), stop = Promise.withResolvers();
  // the first one stops forever after some parts, as a worker that was terminated
  const first = mirror(l, async (kind, range, n) => (n > 4 ? stop.promise : undefined));
  const lost = { ...store, name: store.name + "x", dir, index: () => null };
  void new Loader(lost, first.get).load(l.digest, Promise.resolve(l.diffID));
  await until(() => first.asked.length > 4);
  for (const f of dir.files.values()) f.open.clear();
  const m = mirror(l), reading = partBlob(store, l.digest);
  assert.equal(await new Loader(store, m.get).load(l.digest, Promise.resolve(l.diffID)), true);
  await reading;
  assert.ok(!m.asked.some(([kind]) => kind === "index"));
  const got = m.asked.reduce((n, [, r]) => n + (([a, b]) => b - a + 1)(r.slice(6).split("-").map(Number)), 0);
  assert.ok(got < l.blob.length, `${got} of ${l.blob.length} bytes again`);
});

test("a mirror without the layer in its cache sends all of it", async (t) => {
  const { store } = await setup(t), l = layer(), reading = partBlob(store, l.digest);
  let cached = false, wholes = 0;
  const { get } = mirror(l, (kind) => {
    if (kind !== "blobs" || cached) return undefined;
    wholes++;
    // it keeps the layer when somebody read it to the end
    let at = 0;
    return new Response(new ReadableStream({ async pull(c) {
      await new Promise((r) => setTimeout(r, 1));
      if (at < l.blob.length) c.enqueue(new Uint8Array(l.blob.subarray(at, at += 1000)));
      else { cached = true; c.close(); }
    } }));
  });
  const loaded = new Loader(store, get).load(l.digest, Promise.resolve(l.diffID)), { blob } = await reading;
  assert.deepEqual(Buffer.from(await blob.read(700000, 5000)), l.tar.subarray(700000, 705000));
  assert.equal(await loaded, true);
  await until(() => cached); // the end of the answer comes behind the last part
  assert.ok(wholes <= 3, `${wholes} times the whole layer`);
});

test("lists of parts", () => {
  for (const [text, list] of [["", []], ["0", [0]], ["0,3-5,2\n", [0, 3, 4, 5, 2]], ["7-9", [7, 8, 9]]]) {
    assert.deepEqual(parseParts(text, 10), list);
    assert.equal(formatParts(list), text.trim());
  }
  for (const text of ["10", "3-10", "5-3", "-1", "x", "1;2", "1 2", "99999999999"]) assert.equal(parseParts(text, 10), null, text);
});

test("the parts that the pods before read first come first", async (t) => {
  const { store } = await setup(t), l = layer(), start = l.places.map(([, from]) => from);
  // no part is there before all of the first ones were asked for
  const { promise, resolve } = Promise.withResolvers();
  const m = mirror(l, (kind) => (kind === "blobs" ? promise.then(() => undefined) : undefined), "7,2-3,5");
  const loaded = new Loader(store, m.get).load(l.digest, Promise.resolve(l.diffID)), { blob } = await partBlob(store, l.digest);
  await until(() => m.asked.length === 4);
  assert.deepEqual(m.asked.slice(1).map(([, range]) => range), [[7, 8], [2, 4], [5, 6]].map(([a, b]) => `bytes=${start[a]}-${start[b] - 1}`));
  resolve();
  assert.deepEqual(Buffer.from(await blob.read(700000, 5000)), l.tar.subarray(700000, 705000));
  assert.equal(await loaded, true);
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("the rest of an image waits while somebody waits for another one", async (t) => {
  for (const by of ["a program that reads its image", "the pull of a whole layer"]) await t.test(by, async (t) => {
    const { store } = await setup(t), rest = layer(60), l = layer();
    const a = mirror(rest, () => sleep(100)), b = mirror(l, () => sleep(60));
    const background = new Loader(store, a.get).load(rest.digest, Promise.resolve(rest.diffID));
    await until(() => a.asked.length > 2);
    if (by === "the pull of a whole layer") {
      const end = linkBusy(store);
      t.after(end);
      await sleep(30);
      const n = a.asked.length;
      await sleep(400);
      assert.equal(a.asked.length, n);
      end();
    } else {
      const loaded = new Loader(store, b.get).load(l.digest, Promise.resolve(l.diffID)), { blob } = await partBlob(store, l.digest);
      await blob.read(0, 10);
      const n = a.asked.length;
      for (let at = 200000; at < 900000; at += 200000) await blob.read(at, 10);
      assert.equal(a.asked.length, n);
      assert.equal(await loaded, true);
    }
    assert.equal(await background, true);
  });
});

test("a program does not wait behind a large request for the rest of the image", { timeout: 10000 }, async (t) => {
  const { store } = await setup(t), l = layer(80), start = l.places.map(([, from]) => from), parts = start.length - 1;
  const at = (part) => l.places[part][0], ended = [];
  let large = null, allowed = 0; // the parts of the first large request that the mirror sends
  t.after(() => { allowed = Infinity; });
  const m = mirror(l, (kind, range, n, signal) => {
    if (kind !== "blobs" || large) return undefined;
    const [first, end] = range.slice(6).split("-").map((x, i) => start.indexOf(Number(x) + i));
    if (end - first < 8) return undefined;
    large = { first, end };
    allowed = first + 2;
    signal.addEventListener("abort", () => ended.push(range));
    let next = first;
    return new Response(new ReadableStream({ async pull(c) {
      while (next >= allowed && !signal.aborted) await sleep(5);
      if (signal.aborted) return c.error(signal.reason);
      c.enqueue(new Uint8Array(l.blob.subarray(start[next], start[++next])));
      if (next === end) c.close();
    } }, { highWaterMark: 0 }), { status: 206 });
  });
  const loaded = new Loader(store, m.get).load(l.digest, Promise.resolve(l.diffID)), { blob } = await partBlob(store, l.digest);
  await until(() => large && blob.has(at(large.first), 10));
  const n = m.asked.length;
  // the part that it brings next
  const next = blob.read(at(large.first + 2), 10);
  await sleep(50);
  allowed++;
  await next;
  assert.deepEqual([ended.length, m.asked.length], [0, n]);
  // one that it brings last
  const last = large.end - 1;
  await blob.read(at(last), 10);
  assert.equal(ended.length, 1);
  assert.equal(m.asked[n][1], `bytes=${start[last]}-${start[Math.min(last + 2, parts)] - 1}`);
  assert.equal(await loaded, true);
  const all = await blob.read(0, l.tar.length);
  assert.equal(sha(all), l.diffID);
});

test("a pod tells what it read first, when the service does not know it", async () => {
  const told = async (used, known) => {
    const lists = [];
    await tellFirst({ first: async () => ({ used, known }) }, async (list) => { lists.push(list); return new Response(null); });
    return lists;
  };
  assert.deepEqual(await told([4, 5, 1], []), ["4-5,1"]);
  assert.deepEqual(await told([4, 5, 1], null), []); // an older service
  assert.deepEqual(await told([], [1]), []);
  assert.deepEqual(await told([1, 2, 3, 4, 5], [2, 1, 3, 4, 5]), []);
  assert.deepEqual(await told([1, 2, 3, 4, 5], [1, 2, 3, 4, 5, 6]), []); // about the same
  assert.deepEqual(await told([1, 2, 3, 4, 5], [1, 2, 3, 4, 6]), ["1-5"]);
});

test("the order of the first reads", async (t) => {
  const { store } = await setup(t), l = layer(), m = mirror(l, undefined, "");
  const loaded = new Loader(store, m.get).load(l.digest, Promise.resolve(l.diffID)), { blob } = await partBlob(store, l.digest);
  await blob.read(700000, 5000);
  await loaded;
  await until(() => blob.has(150000, 100000));
  blob.has(710000, 10);
  const from = performance.now();
  assert.deepEqual(await blob.first(), { used: [7, 1, 2], known: [] });
  assert.ok(performance.now() - from > 2000);
});

test("a layer is quiet while the program waits for another one", async (t) => {
  const { store } = await setup(t), pace = { last: 0, waiting: 0 }, slow = Promise.withResolvers();
  const load = async (l, m) => ({ loaded: new Loader(store, m.get).load(l.digest, Promise.resolve(l.diffID)), blob: (await partBlob(store, l.digest, pace)).blob });
  const one = layer(), two = layer(8);
  const a = await load(one, mirror(one, undefined, "")), b = await load(two, mirror(two, (kind) => (kind === "blobs" ? slow.promise : undefined), ""));
  await a.blob.read(700000, 5000);
  const first = a.blob.first(), read = b.blob.read(5000, 100);
  assert.equal(await Promise.race([first, new Promise((r) => setTimeout(r, 4500, "waits"))]), "waits");
  slow.resolve();
  await read;
  await a.blob.read(150000, 10);
  assert.deepEqual(await first, { used: [7, 1], known: [] });
  await Promise.all([a.loaded, b.loaded]);
});

test("a program that ended has read all that it reads", async (t) => {
  const { store } = await setup(t), l = layer(), m = mirror(l, undefined, "");
  const loaded = new Loader(store, m.get).load(l.digest, Promise.resolve(l.diffID)), { blob } = await partBlob(store, l.digest);
  await blob.read(700000, 5000);
  const from = performance.now(), first = blob.first();
  blob.ended();
  assert.deepEqual(await first, { used: [7], known: [] });
  assert.ok(performance.now() - from < 1000);
  await loaded;
});

test("a layer that no program reads needs no timer", async (t) => {
  const { store } = await setup(t), load = async (l, first) => {
    const m = mirror(l, undefined, first), loaded = new Loader(store, m.get).load(l.digest, Promise.resolve(l.diffID)), { blob } = await partBlob(store, l.digest);
    await loaded;
    await until(() => blob.has.length === 2 && blob.readInto);
    return blob;
  };
  const unread = await load(layer(), ""), old = await load(layer(8));
  await new Promise((r) => setTimeout(r, 100));
  const timers = t.mock.method(globalThis, "setTimeout"), first = unread.first();
  // a service that does not know such lists gets none, whatever the program reads
  assert.deepEqual(await old.first(), { used: [], known: null });
  await new Promise((r) => setImmediate(r));
  assert.equal(timers.mock.callCount(), 0);
  timers.mock.restore();
  unread.ended();
  assert.deepEqual(await first, { used: [], known: [] });
});
