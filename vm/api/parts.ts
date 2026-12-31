// Layers that a pod uses while they are still on their way: the pod starts with the names of all
// files, gets the parts of the layer that it reads first, and the rest comes in the background.
//
// It needs an index of the layer next to the registry mirror (backend/index/), made from the layer
// itself: the tar without the data of its files, and places in the gzip file from which the
// browser can unpack. Without the index, or in a browser that does not let two workers open a
// file (all but Chromium), the pull waits for the whole layer.
//
// Two sides:
//   - the loader (class Loader) runs in a worker of its own, one per pod and image. For each layer
//     it waits for the lock of the unpacking, so one loader in all tabs works on a layer. It writes
//     the parts into <digest>.tar, whose size is right from the start. <digest>.parts keeps the
//     index and <digest>.have a byte per part, so the next loader goes on where this one ended.
//   - the reader (partBlob) is the blob of the layer for tabfs, in the worker of the pod. It reads
//     the same file, and asks for what is missing.
// The index service also knows which parts the pods before read first, and the loader gets those at
// once. The readers tell it (tellFirst), so the order needs nobody who keeps it up to date.
// They talk over a BroadcastChannel per layer, because the reader does not know which loader has
// the lock: {need: [first, end]} from a reader, {hello} for a new one, and from the loader
// {state}, {have: [first, end]}, {done} and {none}: the layer has no index.
//
// All loaders of the browser share one link, and a program that waits goes before the rest of an
// image that runs already: linkBusy tells the loaders of the others, which stop their background.
//
// No Node.js API in here.
import { indexBytes, indexFile, openData, TarIndex, unpackLock } from "./layers.ts";
import { SHA256 } from "./sha256.ts";
import type { LayerBlob } from "../host/tabfs.ts";
import type { LayerIndex, OPFSStore } from "./layers.ts";

/** First and end of some parts of a layer. */
type Range = [number, number];
/** What a loader tells of a layer. first: the parts that the pods before read first; null: the service does not know such lists. */
interface State { outs: Float64Array; have: Uint8Array; index: Uint8Array; first: number[] | null }
/** The messages of a layer. */
interface PartsMessage { need?: Range; hello?: true; state?: State; have?: Range; done?: true; none?: true }
/** The blob of a layer that comes in parts (partBlob). */
export interface PartBlob extends LayerBlob {
  has(offset: number, length: number): boolean;
  /** the parts that the program read first, and what the index service knows, once it is up */
  first(): Promise<{ used: number[]; known: number[] | null }>;
  /** The program ended, maybe before it was up for so long, and its worker ends soon. */
  ended(): void;
}
/** Of a pod, the same for all of its layers: when a program read a part for the first time, and how many reads wait for one. */
export interface Pace { last: number; waiting: number }
/** A place in the gzip file from which the browser can unpack. */
interface Place { out: number; start: number; end: number; prelude: number; preludeSize: number; skip: number; tail: number; tailSize: number }
/** A layer of a loader: digest and channel from the start, the rest from #open on. */
interface Layer {
  digest: string;
  channel: BroadcastChannel;
  handle: FileSystemSyncAccessHandle | null;
  marks: FileSystemSyncAccessHandle | null;
  index: Uint8Array;
  size: number;
  places: Place[];
  outs: Float64Array;
  first: number[] | null;
  /** of first */
  next: number;
  have: Uint8Array;
  /** the parts on the way */
  asked: Uint8Array;
  complete: PromiseWithResolvers<void>;
  /** how many parts are missing */
  left: number;
  /** all of it is on its way, from its start */
  whole?: boolean;
}
/** A request for some parts. */
interface PartsRequest { layer: Layer; first: number; end: number; stop?: AbortController }
type Get = (kind: "blobs" | "index", path: string, range?: string, signal?: AbortSignal) => Promise<Response>;

/** Smaller layers come as a whole: the index would take as long. */
export const PARTS_MIN = 1 << 20;
// Parts behind the ones that a program reads, which come with them.
const AHEAD = 1;
// The background waits until nothing was asked for this long (ms), and then takes more parts at
// once for as long as nobody asks.
const QUIET = 100, MOST = 16;
// When an answer takes longer than this to begin (ms), the link is idle for most of the time that a
// reader waits: the background goes on meanwhile, with the parts behind the ones asked for last.
const FAR = 60;
const PART = 256 << 10; // bytes of the blob, about
// Parts on their way that the pods before read first, at least and at most, and per request.
const FIRST = 8, FIRST_MOST = 32, FIRST_SIZE = 4;
const VERSION = 1; // of the index
// A program is up when it read no new part of any layer for so long (ms).
const STARTED = 3000;
// A tar up to this size is read into memory for its digest (#digest).
const SUBTLE_HASH_MAX = 128 << 20;

/** Whether this browser can load a layer in parts: Chromium. */
export const partsSupported = async (dir: FileSystemDirectoryHandle) => {
  if (!navigator.locks || typeof BroadcastChannel === "undefined") return false;
  try {
    // a browser that does not know the mode ignores it, and the second handle fails
    const name = `test-${crypto.randomUUID()}`, f = await dir.getFileHandle(name, { create: true });
    const a = await f.createSyncAccessHandle({ mode: "readwrite-unsafe" });
    try {
      (await f.createSyncAccessHandle({ mode: "readwrite-unsafe" })).close();
      return true;
    } finally {
      a.close();
      await dir.removeEntry(name);
    }
  } catch {
    return false;
  }
};

// the mirror or the way to it, not the data
class LinkError extends Error {}
const link = (e: any): never => { throw new LinkError(e?.message || String(e)); };

const channelOf = (store: string, digest: string) => new BroadcastChannel(`${store}-parts-${digest}`);
const linkOf = (store: string) => new BroadcastChannel(`${store}-parts`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const fileName = (digest: string) => digest.replace(":", "-");

// the last i with outs[i] <= at
function partAt(outs: Float64Array, at: number) {
  let lo = 0, hi = outs.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (outs[mid] <= at) lo = mid; else hi = mid - 1;
  }
  return lo;
}

/**
 * Somebody waits for something else that comes over the link: the background of all loaders stops.
 * @param store of layers.ts, in OPFS
 * @returns ends it
 */
export function linkBusy(store: { name: string }) {
  const link = linkOf(store.name), say = () => link.postMessage(null), timer = setInterval(say, QUIET);
  say();
  return () => { clearInterval(timer); link.close(); };
}

/** The numbers of the list "0,3-5,2" of the index service, or null if it is none. */
export function parseParts(text: string, parts: number) {
  const out = new Set<number>();
  for (const f of text.trim().split(",").filter(Boolean)) {
    const m = f.match(/^(\d{1,7})(?:-(\d{1,7}))?$/), a = Number(m?.[1]), b = Number(m?.[2] ?? a);
    if (!m || a > b || b >= parts) return null;
    for (let i = a; i <= b; i++) out.add(i);
  }
  return [...out];
}

/** The list of the numbers, with ranges where one follows the other. */
export function formatParts(list: number[]) {
  const out: string[] = [];
  for (let i = 0; i < list.length;) {
    let j = i;
    while (list[j + 1] === list[j] + 1) j++;
    out.push(j > i ? `${list[i]}-${list[j]}` : `${list[i]}`);
    i = j + 1;
  }
  return out.join(",");
}

/**
 * Tells the index service which parts a pod read first, once its program is up. It does not when
 * the service knows it already, or does not want to know.
 * @param blob of partBlob
 */
export async function tellFirst(blob: Pick<PartBlob, "first">, tell: (list: string) => Promise<Response>) {
  const { used, known } = await blob.first();
  if (!known || !used.length) return;
  const old = new Set(known), more = used.filter((i) => !old.has(i)).length, less = known.length + more - used.length;
  if ((more + less) * 5 <= used.length) return; // about the same
  await (await tell(formatParts(used))).body?.cancel();
}

/**
 * The reader of a layer. It resolves once a loader has the index: {index, blob} as the store
 * returns them for a layer that is there, or null when the layer has no index or came as a whole.
 * @param store of layers.ts, in OPFS
 * @param pace of the pod, the same for all of its layers: when a
 *   program read a part for the first time, and how many reads wait for one. A program that waits for
 *   one layer reads nothing of the others, so a quiet layer alone does not say that it is up
 */
export async function partBlob(store: OPFSStore, digest: string, pace: Pace = { last: 0, waiting: 0 }) {
  const channel = channelOf(store.name, digest);
  let outs: Float64Array, have: Uint8Array | null = null, handle: FileSystemSyncAccessHandle | null = null, known: number[] | null = null;
  let waiting: { range: Range; resolve(): void }[] = [];
  // the parts in the order of the first read of each
  const used = new Set<number>();
  let watch = true; // whether a new one still matters
  const begun = Promise.withResolvers<void>(), ended = Promise.withResolvers<void>();
  const use = (offset: number, length: number) => {
    if (!watch) return;
    const { size } = used;
    for (let i = partAt(outs, offset), end = partAt(outs, offset + length - 1); i <= end; i++) used.add(i);
    if (used.size > size) pace.last = performance.now();
    if (!size) begun.resolve();
  };
  const handleOf = async () => (await store.dir.getFileHandle(fileName(digest) + ".tar"));
  const missing = (offset: number, length: number): Range | null => {
    const end = partAt(outs, offset + length - 1) + 1;
    let first = partAt(outs, offset);
    while (first < end && have![first]) first++;
    return first < end ? [first, end] : null;
  };
  const blob: PartBlob = {
    has(offset, length) { use(offset, length); return handle !== null && !missing(offset, length); },
    readInto: (offset, dest) => handle!.read(dest, { at: offset }),
    async first() {
      // Many layers are never read, and not every service knows such lists: no timer for them.
      const up = async () => {
        await begun.promise;
        while (watch && (pace.waiting || performance.now() < pace.last + STARTED)) await sleep(STARTED / 4);
      };
      if (known) await Promise.race([up(), ended.promise]);
      watch = false;
      return { used: [...used], known };
    },
    // The program ended, maybe before it was up for so long, and its worker ends soon.
    ended() { ended.resolve(); },
    async read(offset, length) {
      use(offset, length);
      while (have && missing(offset, length)) {
        const range = missing(offset, length)!;
        pace.waiting++;
        await new Promise<void>((resolve) => { waiting.push({ range, resolve }); channel.postMessage({ need: range }); });
        pace.waiting--;
        pace.last = performance.now();
      }
      const dest = new Uint8Array(length);
      if (handle) handle.read(dest, { at: offset });
      else dest.set(await whole!.read!(offset, length));
      return dest;
    },
  };
  let whole: LayerBlob | null = null; // the layer as openData opens it, once it is complete
  // The file is complete. The handles that can write keep the others from a read-only one, so all
  // pods let go of theirs, and one that is faster reads the file as a Blob for a moment.
  const finish = async () => {
    const file = await handleOf();
    whole = await openData(await file.getFile());
    handle!.close();
    handle = null;
    have = null;
    channel.close();
    for (const w of waiting.splice(0)) w.resolve();
    for (let ms = 20; ms < 20000; ms *= 3) {
      await sleep(ms);
      const data = await openData(file);
      if (!data.readInto) continue;
      blob.readInto = data.readInto;
      blob.has = (offset, length) => { use(offset, length); return true; };
      return;
    }
  };
  const answer = Promise.withResolvers<{ index: LayerIndex; blob: PartBlob } | null>();
  channel.onmessage = async ({ data: m }: MessageEvent<PartsMessage>) => {
    if (m.none || (m.done && !have)) {
      channel.close();
      answer.resolve(null);
    } else if (m.state) {
      const first = !have;
      ({ outs, have, first: known } = m.state);
      if (first) {
        try {
          handle = await (await handleOf()).createSyncAccessHandle({ mode: "readwrite-unsafe" });
          answer.resolve({ index: indexBytes(m.state.index), blob });
        } catch (e) {
          answer.reject(e);
        }
      }
      // what the loader before did not bring
      for (const w of waiting) channel.postMessage({ need: w.range });
    } else if (m.have && have) {
      have.fill(1, m.have[0], m.have[1]);
      waiting = waiting.filter((w) => {
        for (let i = w.range[0]; i < w.range[1]; i++) if (!have![i]) return true;
        w.resolve();
        return false;
      });
    } else if (m.done) {
      finish().catch((e) => console.error("the layer cannot be opened:", e));
    }
  };
  channel.postMessage({ hello: true });
  return answer.promise;
}

/**
 * The loader of the layers of an image.
 */
export class Loader {
  declare store: OPFSStore;
  declare get: Get;
  declare layers: Layer[];
  declare asked: number;
  declare running: number;
  declare background: Set<PartsRequest>;
  declare ahead: number;
  declare open: number;
  declare size: number;
  declare timer: ReturnType<typeof setTimeout> | 0;
  declare wait: number;
  declare rate: number;
  declare at: { layer: Layer; part: number } | null;
  declare others: number;
  declare link: BroadcastChannel;
  declare hashing: Promise<string> | undefined;

  /**
   * @param store of layers.ts, in OPFS
   * @param get asks the mirror
   */
  constructor(store: OPFSStore, get: Get) {
    this.store = store;
    this.get = get;
    this.layers = []; // that this loader has the lock of
    this.asked = 0; // when a reader wanted something last
    this.running = 0; // requests for readers
    this.background = new Set(); // its requests
    this.ahead = 0; // parts on their way that the pods before read first
    this.open = 0; // answers that come right now
    this.size = 1; // parts of the next request of the background
    this.timer = 0;
    this.wait = 0; // ms until an answer begins, lately
    this.rate = 0; // bytes per ms after that, of all requests
    this.at = null; // {layer, part} behind the ones that a reader asked for last
    this.others = -Infinity; // when somebody else waited for the link last
    this.link = linkOf(store.name);
    this.link.onmessage = () => { this.others = performance.now(); this.size = 1; this.#yield(); };
  }

  close() { this.link.close(); }

  /**
   * Loads a layer. It resolves when all of it is there (true), or with false when there is no index.
   * @param digest of the blob
   * @param diffID the digest of the tar, from the config of the image
   */
  load(digest: string, diffID: Promise<string | undefined>): Promise<boolean> {
    return navigator.locks.request(unpackLock(this.store.name, digest), async () => {
      const channel = channelOf(this.store.name, digest);
      const layer = { digest, channel, handle: null } as Layer;
      try {
        if (await this.store.index(digest)) { channel.postMessage({ done: true }); return true; }
        // No room in the storage, for example: the pull of the whole layer then says what is wrong.
        const open = await this.#open(layer).catch((e) => { console.warn(`${digest} does not come in parts: ${e?.message || e}`); return false; });
        if (!open) { channel.postMessage({ none: true }); return false; }
        const state = () => channel.postMessage({ state: { outs: layer.outs, have: layer.have, index: layer.index, first: layer.first } });
        channel.onmessage = ({ data: m }: MessageEvent<PartsMessage>) => {
          if (m.hello) state();
          else if (m.need) this.#need(layer, m.need);
        };
        this.layers.push(layer);
        state();
        this.#pump();
        await layer.complete.promise;
        this.layers.splice(this.layers.indexOf(layer), 1);
        await this.#finish(layer, await diffID);
        return true;
      } finally {
        layer.handle?.close();
        layer.marks?.close();
        // the message must leave before the lock: the next loader answers for itself
        channel.close();
      }
    });
  }

  async #open(layer: Layer) {
    const { dir } = this.store, name = fileName(layer.digest);
    const kept = await dir.getFileHandle(name + ".parts").then((f) => f.getFile()).catch(() => null);
    if (kept?.size === 0) return false; // it was wrong (#finish)
    let head: Blob | null = kept, first: string | null | undefined = null;
    if (!head) {
      const [r, f] = await Promise.all(["", "/first"].map((x) => this.get("index", layer.digest + x).catch(() => null)));
      first = f?.ok ? await f.text().catch(() => null) : void f?.body?.cancel();
      if (!r?.ok) { void r?.body?.cancel(); return false; }
      head = await r.blob();
    }
    const bytes = new Uint8Array(await new Response(head.stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer());
    const line = bytes.indexOf(10), { version, size, places } = JSON.parse(new TextDecoder().decode(bytes.subarray(0, line)));
    if (version !== VERSION) return false;
    const names = new TarIndex({ data: false });
    names.push(bytes.subarray(line + 1));
    layer.index = indexFile({ entries: names.entries, size });
    layer.size = size;
    layer.places = places.map(([out, start, end, prelude, preludeSize, skip, tail, tailSize]: number[]) => ({ out, start, end, prelude, preludeSize, skip, tail, tailSize }));
    layer.outs = Float64Array.from(layer.places, (p) => p.out);
    const parts = places.length - 1;
    layer.first = first == null ? null : parseParts(first, parts); // null: the service does not know such lists
    layer.next = 0; // of them
    layer.have = new Uint8Array(parts);
    layer.asked = new Uint8Array(parts); // on the way
    layer.complete = Promise.withResolvers();
    layer.handle = await (await dir.getFileHandle(name + ".tar", { create: true })).createSyncAccessHandle({ mode: "readwrite-unsafe" });
    layer.marks = await (await dir.getFileHandle(name + ".have", { create: true })).createSyncAccessHandle();
    if (kept && layer.handle.getSize() === size) layer.marks.read(layer.have, { at: 0 });
    else {
      layer.marks.truncate(0);
      // An index without its tar is left when the system crashed, or when the tab closed while the
      // layer was removed. With a tar of the full size, it would look like the one of a whole layer.
      await dir.removeEntry(name + ".tabfs").catch((e) => { if (e?.name !== "NotFoundError") throw e; });
      layer.handle.truncate(size);
      const f = await (await dir.getFileHandle(name + ".parts", { create: true })).createSyncAccessHandle();
      f.truncate(0);
      f.write(new Uint8Array(await head.arrayBuffer()));
      f.close();
    }
    layer.left = parts - layer.have.reduce((n, x) => n + x, 0);
    if (!layer.left) layer.complete.resolve();
    return true;
  }

  // A reader needs the parts from first to end.
  #need(layer: Layer, [first, end]: Range) {
    this.asked = performance.now();
    this.size = 1;
    this.link.postMessage(null);
    this.#yield(layer, first);
    if (layer.whole) return; // it comes
    const last = Math.min(end + AHEAD, layer.have.length);
    this.at = { layer, part: last };
    for (let a = first; a < last;) {
      if (layer.have[a] || layer.asked[a]) { a++; continue; }
      let b = a + 1;
      while (b < last && !layer.have[b] && !layer.asked[b]) b++;
      this.running++;
      void this.#fetch({ layer, first: a, end: b }).finally(() => { this.running--; this.#pump(); });
      a = b;
    }
    this.#pump();
  }

  // The background: the missing parts in their order, one request after the other at first.
  #pump() {
    this.#known();
    if (this.ahead) return; // calls again
    const now = performance.now(), mine = this.asked + QUIET - now;
    if ((mine > 0 || this.running) && this.wait > FAR) {
      // so little that it does not slow the readers much
      if (!this.background.size) this.#more(Math.min(MOST, this.#pipe));
      return;
    }
    if (this.timer) return;
    // a program that waits in another pod says so with every part that it gets
    const quiet = Math.max(mine, this.others + QUIET + this.wait + (this.rate && 2 * PART / this.rate) - now);
    if (quiet > 0) {
      this.timer = setTimeout(() => { this.timer = 0; this.#pump(); }, quiet);
      return;
    }
    if (this.running) return; // calls again
    while (this.background.size < (this.size < MOST ? 1 : 3)) {
      const { size } = this;
      if (!this.#more(size, () => { if (this.size === size) this.size = Math.min(MOST, size * 2); })) return;
    }
  }

  // The parts that come in the time that a request waits.
  get #pipe() { return Math.max(1, Math.round(this.wait * this.rate / PART)); }

  // A program waits, for this part of the layer or for another image: the large requests of the
  // background end, unless they bring the part next. What they did not bring comes later.
  #yield(layer?: Layer, part?: number) {
    const most = this.#pipe;
    for (const r of this.background) {
      if (r.layer.whole || r.end - r.first <= most || (r.layer === layer && part! >= r.first && part! <= r.first + most)) continue;
      r.layer.asked.fill(0, r.first, r.end);
      this.background.delete(r);
      r.stop!.abort();
    }
  }

  // The parts that the pods before read first, in that order, the layers by turns.
  #known() {
    const most = Math.min(FIRST_MOST, Math.max(FIRST, Math.round(2 * this.wait * this.rate / PART)));
    const free = (layer: Layer, i: number) => i < layer.have.length && !layer.have[i] && !layer.asked[i];
    for (let more = true; more;) {
      more = false;
      for (const layer of this.layers) {
        const { first } = layer;
        while (first && layer.next < first.length && !free(layer, first[layer.next])) layer.next++;
        if (!first || layer.next === first.length || layer.whole || this.ahead >= most) continue;
        const a = first[layer.next++];
        let b = a + 1;
        while (b - a < FIRST_SIZE && first[layer.next] === b && free(layer, b)) { b++; layer.next++; }
        const n = b - a;
        this.ahead += n;
        this.link.postMessage(null);
        void this.#fetch({ layer, first: a, end: b }).finally(() => { this.ahead -= n; this.#pump(); });
        more = true;
      }
    }
  }

  // The next request of the background, for up to size parts.
  #more(size: number, then?: () => void) {
    const next = this.#next(size);
    if (!next) return false;
    next.stop = new AbortController();
    this.background.add(next);
    void this.#fetch(next).then(then).finally(() => { this.background.delete(next); this.#pump(); });
    return true;
  }

  // The missing parts behind the ones that a reader asked for last, then the ones from the start.
  #next(size: number): PartsRequest | null {
    const { at } = this;
    for (const [layer, from] of [...at ? [[at.layer, at.part] as const] : [], ...this.layers.map((l) => [l, 0] as const)]) {
      if (layer.whole || !this.layers.includes(layer)) continue;
      const free = (i: number) => i < layer.have.length && !layer.have[i] && !layer.asked[i];
      for (let a = from; a < layer.have.length; a++) {
        if (!free(a)) continue;
        let b = a + 1;
        while (b - a < size && free(b)) b++;
        return { layer, first: a, end: b };
      }
    }
    return null;
  }

  // Gets the parts from first to end, and tries again until they are there: for a program in the
  // pod, a broken connection is a slow disk. When a part does not unpack, the index is wrong, and
  // the mirror may have deleted the one that this page kept: then the layer comes from its start,
  // which needs none, and only once for all that wait for a part. r.first moves on with the parts
  // that are there.
  async #fetch(r: PartsRequest) {
    const { layer, end, stop } = r;
    layer.asked.fill(1, r.first, end);
    let bad = 0;
    for (let wait = 500; ; wait = Math.min(wait * 2, 15000)) {
      try {
        while (r.first < end && layer.have[r.first]) r.first++;
        if (r.first === end || stop?.signal.aborted) return;
        if (bad < 3) await this.#unpack(layer, r.first, end, (n) => (r.first = n), false, stop?.signal);
        else {
          if (layer.whole) throw new LinkError("the whole layer is on its way");
          layer.whole = true;
          try { await this.#unpack(layer, 0, layer.have.length, () => {}, true); } finally { layer.whole = false; }
        }
        return;
      } catch (e) {
        if (stop?.signal.aborted) return;
        console.warn(`${layer.digest}: ${(e as Error | undefined)?.message || e}, trying again`);
        if (!(e instanceof LinkError)) bad++;
        await sleep(wait);
      }
    }
  }

  async #unpack(layer: Layer, first: number, end: number, got: (part: number) => void, whole = false, signal: AbortSignal | undefined = undefined): Promise<void> {
    const { digest, places } = layer, a = places[first], b = places[end], start = performance.now();
    const range = async (kind: "blobs" | "index", path: string, from: number, to: number) => {
      const r = await this.get(kind, path, `bytes=${from}-${to - 1}`, signal).catch(link);
      if (kind === "index" && r.status === 404) { void r.body?.cancel(); throw new Error("the mirror has no index anymore"); }
      if (r.status !== 206 && !(r.status === 200 && kind === "blobs")) { void r.body?.cancel(); throw new LinkError(`${r.url}: ${r.status} instead of a part`); }
      return r;
    };
    const [prelude, blob] = await Promise.all([
      a.preludeSize ? range("index", `${digest}/preludes`, a.prelude, a.prelude + a.preludeSize).then((r) => r.arrayBuffer().catch(link)) : null,
      range("blobs", digest, a.start, b.end),
    ]);
    if (blob.status === 206) {
      const now = performance.now(), mix = (old: number, x: number) => old ? old * 0.7 + x * 0.3 : x;
      this.wait = mix(this.wait, now - start);
      this.open++;
      try {
        await this.#write(layer, first, end, blob.body!, prelude, got);
        this.rate = mix(this.rate, this.open * (b.end - a.start) / (performance.now() - now)); // of the link
      } finally { this.open--; }
      return;
    }
    // A registry:3 that does not have the layer in its cache (anymore) ignores the range, and keeps
    // the layer only if somebody reads all of it.
    if (layer.whole && !whole) { void blob.body!.cancel(); throw new LinkError("the mirror sends the whole layer"); }
    layer.whole = true;
    try {
      let skip = places[0].start, left = places.at(-1)!.end - skip;
      const body = blob.body!.pipeThrough(new TransformStream({
        transform(bytes, c) {
          const data = bytes.subarray(skip).subarray(0, left);
          skip -= Math.min(skip, bytes.length);
          left -= data.length;
          if (data.length) c.enqueue(data);
        },
      }));
      await this.#write(layer, 0, places.length - 1, body, null, got);
    } finally {
      layer.whole = false;
    }
  }

  // Unpacks the bytes of the parts from first to end into the tar.
  async #write(layer: Layer, first: number, end: number, stream: ReadableStream<Uint8Array>, prelude: ArrayBuffer | null, got: (part: number) => void) {
    const { places, handle } = layer, a = places[first], b = places[end];
    const ds = new DecompressionStream("deflate-raw"), w = ds.writable.getWriter(), body = stream.getReader();
    const feed = (async () => {
      try {
        if (prelude) await w.write(new Uint8Array(prelude));
        for (;;) {
          const { done, value } = await body.read().catch(link);
          if (done) break;
          await w.write(value as Uint8Array<ArrayBuffer>);
        }
        if (b.tailSize) await w.write(Uint8Array.of(b.tail & 255, b.tail >> 8 & 255, b.tail >> 16 & 255).subarray(0, b.tailSize));
        await w.close();
      } catch (e) {
        void body.cancel().catch(() => {});
        await w.abort(e).catch(() => {});
        throw e;
      }
    })();
    feed.catch(() => {});
    let at = a.out - a.skip, part = first;
    const out = ds.readable.getReader();
    for (;;) {
      const { done, value } = await out.read();
      if (done) break;
      const bytes = at < a.out ? value.subarray(Math.min(a.out - at, value.length)) : value;
      at += value.length;
      if (bytes.length && handle!.write(bytes, { at: at - bytes.length }) !== bytes.length) throw new Error("no space left on device");
      let n = part;
      while (n < end && places[n + 1].out <= at) n++;
      if (n > part) { this.#have(layer, part, n); got(part = n); }
    }
    await feed;
    if (at !== b.out) throw new Error(`the parts ${first} to ${end} have ${at - a.out} instead of ${b.out - a.out} bytes`);
  }

  #have(layer: Layer, first: number, end: number) {
    for (let i = first; i < end; i++) if (!layer.have[i]) { layer.have[i] = 1; layer.left--; }
    layer.marks!.write(layer.have.subarray(first, end), { at: first });
    layer.channel.postMessage({ have: [first, end] });
    if (this.running || this.ahead) this.link.postMessage(null);
    if (!layer.left) layer.complete.resolve();
  }

  // The digest of the whole tar, one layer at a time: crypto.subtle is native and runs on another
  // thread, but it wants all bytes at once. each gets the bytes in their order.
  #digest({ handle, size }: Layer, each: (bytes: Uint8Array) => void) {
    const run = async () => {
      if (size <= SUBTLE_HASH_MAX) {
        const all = new Uint8Array(size);
        handle!.read(all, { at: 0 });
        each(all);
        return "sha256:" + [...new Uint8Array(await crypto.subtle.digest("SHA-256", all))].map((x) => x.toString(16).padStart(2, "0")).join("");
      }
      const hash = new SHA256(), buf = new Uint8Array(1 << 20);
      for (let at = 0; at < size; at += buf.length) {
        const bytes = buf.subarray(0, handle!.read(buf, { at }));
        hash.update(bytes);
        each(bytes);
        await sleep(0); // the other layers
      }
      return "sha256:" + hash.hex();
    };
    return (this.hashing = (this.hashing ?? Promise.resolve()).then(run));
  }

  // Checks the whole tar and makes a layer of the store of it. What stays does not depend on the
  // index of the mirror: the names come from the tar now.
  async #finish(layer: Layer, diffID: string | undefined) {
    const { dir } = this.store, name = fileName(layer.digest), names = new TarIndex();
    const got = await this.#digest(layer, (bytes) => names.push(bytes)), good = got === diffID;
    if (good) {
      const f = await (await dir.getFileHandle(name + ".tabfs", { create: true })).createSyncAccessHandle();
      f.truncate(0);
      f.write(indexFile({ entries: names.entries, size: layer.size }));
      f.close();
      await dir.removeEntry(`${name}.parts`);
    } else {
      // The pods that run with it go on. An empty index: the next pull takes the whole layer.
      const f = await (await dir.getFileHandle(name + ".parts")).createSyncAccessHandle();
      f.truncate(0);
      f.close();
      console.error(`the layer ${layer.digest} unpacks to ${got} instead of ${diffID}`);
    }
    layer.handle!.close();
    layer.marks!.close();
    layer.handle = layer.marks = null;
    await dir.removeEntry(`${name}.have`);
    if (good) layer.channel.postMessage({ done: true });
  }
}
