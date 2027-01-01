// The store of the image layers in the browser, what /var/lib/containerd is on
// a real node. Every layer of an image is unpacked once into the origin
// private file system (OPFS) of the browser: the uncompressed tar as it is,
// plus an index with the path, metadata and offset of every entry, in the
// format of tabfs, the file system of the kernel of the pods
// (../host/tabfs.ts). The kernel gets the bytes of the index as
// they are, so a pod parses nothing of an image, and it reads the files
// straight from the tar. A layer is shared by all pods and all tabs, and it
// is still there after a reload.
//
// Without OPFS (a private window in some browsers) the layers stay in the
// memory of the worker and go with the pod.
//
// OPFS: <directory>/layers/<digest>.tar and <digest>.tabfs. The index is
// written last: a layer without one was not unpacked to the end.
// <digest>.used is touched a second after a pod starts with the layer.
// <digest>.parts and <digest>.have belong to a layer that is there in parts
// (parts.ts).
// <digest>.forgotten marks a layer that the embedder wanted to delete while a
// pod still ran with it.
//
// Image garbage collection works like the one of the kubelet: when the
// layers take more than 85 % of the image file system (IMAGE_FS, or half of
// the quota of the origin if that is less), the least recently used layers
// go until 80 % are left. A layer that a pod in any tab runs with is never
// collected (a shared Web Lock per layer, held by the worker of the pod), and
// neither is one used in the last 2 minutes (imageMinimumGCAge), except by a
// pod that ended within a second. A browser may
// have less room than its quota says: when a write fails for that, all other
// layers go (makeRoom), as on a node with DiskPressure.
//
// No Node.js API in here.
import { layerIndex, nameOf } from "../host/tabfs.ts";
import type { LayerBlob, TarEntry } from "../host/tabfs.ts";
import type { Bytes } from "../host/types.ts";

/** What a file of a layer is given as: one of the store, or its bytes. */
export type Source = FileSystemFileHandle | Blob | Uint8Array;
/** The index of a layer: into reads it into dest, the memory of the kernel. */
export interface LayerIndex { size: number; into(dest: Uint8Array): unknown }
/** What a tar has: the entries, and its size in bytes. */
interface TarList { entries: TarEntry[]; size: number }
/** Unpacks a layer that is compressed with zstd. It may use the memory of a chunk again after write. */
export type Unzstd = (chunks: AsyncIterable<Uint8Array>, write: (chunk: Uint8Array) => void) => Promise<void>;
type Fetch = () => Promise<ReadableStream<Uint8Array>>;

// Not 4 << 30: JavaScript shifts in 32 bits, and that is 0.
const IMAGE_FS = 4 * 2 ** 30;
const HIGH = 0.85, LOW = 0.8, MIN_AGE = 2 * 60 * 1000;

// imageFSCapacity returns the size of the image file system in bytes:
// IMAGE_FS, or half of the quota of the origin if that is less. The root
// file system of a pod can show it as its size, like the disk of
// /var/lib/containerd in a container on a real node.
export async function imageFSCapacity() {
  let capacity = IMAGE_FS;
  try {
    const { quota } = await navigator.storage.estimate();
    if (quota) capacity = Math.min(capacity, quota / 2);
  } catch { /* no estimate */ }
  return capacity;
}

// The Web Locks of a layer. name is the directory of the store: a pod holds the
// first one, shared, for as long as it runs with the layer. A pull holds the
// second one while it unpacks the layer.
export const useLock = (name: string, digest: string | undefined) => `${name}-image-${digest}`;
export const unpackLock = (name: string, digest: string) => `${name}-layer-${digest}`;

// layersFree resolves once no pod and no pull has a layer of the store, or after ms: the lock
// of a worker that was ended goes some milliseconds later.
export async function layersFree(store: string, ms: number) {
  const ours = [useLock(store, ""), unpackLock(store, "")];
  for (const end = performance.now() + ms; performance.now() < end; await new Promise((r) => setTimeout(r, 10))) {
    const { held } = await navigator.locks?.query?.() ?? {};
    if (held && !held.some((l) => ours.some((name) => l.name!.startsWith(name)))) return;
  }
}

// A worker that was ended may have a file open a moment longer than it has its lock. removeFile
// waits for that, and reports whether the file is gone.
async function removeFile(dir: FileSystemDirectoryHandle, name: string) {
  for (const end = performance.now() + 500; ; await new Promise((r) => setTimeout(r, 10))) {
    try {
      await dir.removeEntry(name);
      return true;
    } catch (e) {
      if ((e as Error | null)?.name !== "NoModificationAllowedError") return true; // most layers have only some of the files
      if (performance.now() > end) return false;
    }
  }
}

// removeLayer deletes the files of a layer, unless a pod in any tab runs with
// it or a pull unpacks it. It reports whether the layer is gone. dir is
// <store>/layers, file the name of the files without extension.
export async function removeLayer(store: string, dir: FileSystemDirectoryHandle, file: string): Promise<boolean> {
  const rm = async () => {
    // the index first: the rest without it is no layer
    for (const ext of ["tabfs", "json", "tar", "used", "forgotten", "parts", "have"]) if (!await removeFile(dir, `${file}.${ext}`)) return false;
    return true;
  };
  if (!navigator.locks) return rm();
  const digest = file.replace("-", ":");
  return !!(await navigator.locks.request(useLock(store, digest), { ifAvailable: true }, (free) => free &&
    navigator.locks.request(unpackLock(store, digest), { ifAvailable: true }, (idle) => idle && rm())));
}

// The file of the index has a head of 16 bytes: the magic, the version of the
// format, and the size of the tar it belongs to. An index of another version
// is made again from the tar (reindex). Version 2 (until v2.4.0) had some
// hard links as two files, and lost that a layer replaced a directory.
const MAGIC = 0x31584254, VERSION = 3, HEAD = 16; // "TBX1"
const TOTAL = 16; // where the index itself has its size (encode of ../host/tabfs.ts)

export function indexFile({ entries, size }: TarList) {
  const index = layerIndex(entries);
  const b = new Uint8Array(HEAD + index.length), v = new DataView(b.buffer);
  v.setUint32(0, MAGIC, true);
  v.setUint32(4, VERSION, true);
  v.setFloat64(8, size, true);
  b.set(index, HEAD);
  return b;
}

// what the file is, by its first bytes: the version of an index of this tar, or 0. One that was
// written only in part (the system crashed) is none.
const versionOf = (head: DataView, size: number, tarSize: number) => (head.byteLength === HEAD + TOTAL + 4 && head.getUint32(0, true) === MAGIC &&
  head.getFloat64(8, true) === tarSize && head.getUint32(HEAD + TOTAL, true) === size - HEAD ? head.getUint32(4, true) : 0);

const SCAN = 1 << 20;
const lengthOf = (x: Blob | Uint8Array) => (x instanceof Uint8Array ? x.length : x.size);
const slice = async (x: Blob | Uint8Array, from: number, to: number) => (x instanceof Uint8Array ? x.subarray(from, to) : new Uint8Array(await x.slice(from, to).arrayBuffer()));

// Makes the index of a layer again from its tar, which is in the storage as a whole: only the
// headers are read, not the data of large files. The file gets its new head last, so one that
// breaks off is still of the old version. It stays old when a pod of another tab has it open.
async function reindex(source: Source, tar: Blob | Uint8Array) {
  const names = new TarIndex(), size = lengthOf(tar);
  for (let at = 0; at < size && !names.done;) {
    const chunk = await slice(tar, at, at + SCAN);
    names.push(chunk);
    at += chunk.length;
    if (names.skip > 0 && !names.meta) { at += names.skip; names.pos += names.skip; names.skip = 0; }
  }
  const b = indexFile({ entries: names.entries, size });
  if (source instanceof Uint8Array || source instanceof Blob) return indexBytes(b);
  try {
    const h = await (source as FileSystemFileHandle).createSyncAccessHandle();
    try {
      write(h, b.subarray(HEAD), HEAD);
      h.truncate(b.length);
      write(h, b.subarray(0, HEAD), 0);
    } finally {
      h.close();
    }
  } catch { /* the next pod makes it again */ }
  return indexBytes(b);
}

// in memory: for a browser that cannot read the file straight into the kernel
export const indexBytes = (b: Uint8Array): LayerIndex => ({ size: b.length - HEAD, into: (dest) => dest.set(b.subarray(HEAD, HEAD + dest.length)) });

const syncHandles = () => typeof FileSystemFileHandle !== "undefined" && "createSyncAccessHandle" in FileSystemFileHandle.prototype;

/**
 * Opens the unpacked tar of a layer for the kernel in this worker: a blob for a mount of tabfs.
 * @returns {data} or {read(offset, length), readInto?(offset, dest)}
 */
export async function openData(source: Source): Promise<LayerBlob> {
  if (source instanceof Uint8Array) return { data: source };
  const file = source instanceof Blob ? source : await source.getFile();
  const blob: LayerBlob = { read: async (offset, length) => new Uint8Array(await file.slice(offset, offset + length).arrayBuffer()) };
  if (file === source) return blob;
  // In the worker of a pod, a sync access handle reads straight into the
  // pages of the kernel (readInto gets a view of its memory), and the read
  // is done when the call returns. Pods share layers, which the "read-only"
  // mode allows (Chrome 121+). A browser that does not know the mode
  // (Firefox 162) gives the one handle that a file can have: the first pod
  // with the layer keeps it, and the others read the Blob, which works
  // beside a handle. The handle closes with the worker of the pod.
  try {
    const h = await (source as FileSystemFileHandle).createSyncAccessHandle({ mode: "read-only" });
    blob.readInto = (offset, dest) => h.read(dest, { at: offset });
  } catch {
    // another pod has the handle, or there are none here (not a dedicated worker, old browser)
  }
  return blob;
}

/**
 * Opens the index of a layer (indexFile): {size, into(dest)}, or null when it is not one, or not
 * the one of a tar of tarSize bytes. into reads the file straight into dest (the memory of the
 * kernel) through a read-only sync access handle, which closes with the worker; without such
 * handles the bytes are read once and kept.
 * An index of an older version is made again from the tar.
 * @param whole whether the tar has all of its data (default yes)
 */
export async function openIndex(source: Source, tar: Blob | Uint8Array, whole: () => Promise<boolean> = async () => true): Promise<LayerIndex | null> {
  const file = source instanceof Uint8Array || source instanceof Blob ? source : await source.getFile();
  const head = await slice(file, 0, HEAD + TOTAL + 4);
  const version = versionOf(new DataView(head.buffer, head.byteOffset, head.length), lengthOf(file), lengthOf(tar));
  if (!version) return null;
  if (version !== VERSION) return await whole() ? reindex(source, tar) : null;
  if (file instanceof Uint8Array) return indexBytes(file);
  if (file !== source) {
    try {
      const h = await (source as FileSystemFileHandle).createSyncAccessHandle({ mode: "read-only" });
      return { size: file.size - HEAD, into: (dest) => h.read(dest, { at: HEAD }) };
    } catch { /* read it below */ }
  }
  return indexBytes(new Uint8Array(await file.arrayBuffer()));
}

const dec = new TextDecoder();

function str(b: Uint8Array, off: number, len: number) {
  let end = off;
  while (end < off + len && b[end] !== 0) end++;
  return nameOf(b.subarray(off, end));
}

function oct(b: Uint8Array, off: number, len: number) {
  // base-256 for large numbers (GNU)
  if (b[off] & 0x80) {
    let n = 0;
    for (let i = off + 1; i < off + len; i++) n = n * 256 + b[i];
    return n;
  }
  const s = str(b, off, len).trim();
  return s ? parseInt(s, 8) : 0;
}

// The capabilities of a file (setcap): the one extended attribute that the index of a layer has, in hex.
const CAPABILITIES = "SCHILY.xattr.security.capability";

// pax parses an extended header: "<len> <key>=<value>\n" records.
function pax(b: Uint8Array) {
  const out: Record<string, string> = {};
  let i = 0;
  while (i < b.length) {
    const sp = b.indexOf(0x20, i);
    if (sp < 0) break;
    const len = parseInt(dec.decode(b.subarray(i, sp)), 10);
    if (!len) break;
    const rec = b.subarray(sp + 1, i + len - 1);
    const eq = rec.indexOf(0x3d);
    if (eq > 0) {
      const key = dec.decode(rec.subarray(0, eq)), value = rec.subarray(eq + 1);
      out[key] = key === CAPABILITIES ? Array.from(value, (x) => x.toString(16).padStart(2, "0")).join("") : nameOf(value);
    }
    i += len;
  }
  return out;
}

// TarIndex reads a tar as it streams by and lists its entries:
// [path, type, permissions, uid, gid, mtime, size, offset of the data, link, capabilities if it has some].
export class TarIndex {
  declare data: boolean;
  declare pos: number;
  declare hdr: Uint8Array;
  declare hlen: number;
  declare skip: number;
  declare meta: { type: string; buf: Uint8Array; got: number } | null;
  declare done: boolean;
  declare longName: string | null;
  declare longLink: string | null;
  declare ext: Record<string, string>;
  declare global: Record<string, string>;
  declare entries: TarEntry[];

  /**
   * @param o.data false: what comes is a tar without the data of its files
   */
  constructor({ data = true }: { data?: boolean } = {}) {
    this.data = data;
    this.pos = 0;
    this.hdr = new Uint8Array(512);
    this.hlen = 0;
    this.skip = 0; // bytes of data (and padding) still to come
    this.meta = null; // the data of a header that belongs to the next entry
    this.done = false;
    this.longName = this.longLink = null;
    this.ext = {};
    this.global = {};
    this.entries = [];
  }

  push(chunk: Uint8Array) {
    let i = 0;
    while (i < chunk.length && !this.done) {
      if (this.skip > 0) {
        const n = Math.min(this.skip, chunk.length - i);
        const m = this.meta;
        if (m && m.got < m.buf.length) {
          const k = Math.min(n, m.buf.length - m.got);
          m.buf.set(chunk.subarray(i, i + k), m.got);
          m.got += k;
        }
        this.skip -= n;
        this.pos += n;
        i += n;
        if (this.skip === 0 && m) this.#meta();
        continue;
      }
      const n = Math.min(512 - this.hlen, chunk.length - i);
      this.hdr.set(chunk.subarray(i, i + n), this.hlen);
      this.hlen += n;
      this.pos += n;
      i += n;
      if (this.hlen === 512) {
        this.hlen = 0;
        this.#header();
      }
    }
  }

  #meta() {
    const { type, buf } = this.meta!;
    this.meta = null;
    if (type === "L") this.longName = str(buf, 0, buf.length);
    else if (type === "K") this.longLink = str(buf, 0, buf.length);
    else if (type === "x") this.ext = pax(buf);
    else if (type === "g") this.global = { ...this.global, ...pax(buf) };
  }

  #header() {
    const h = this.hdr;
    if (h.every((x) => x === 0)) { this.done = true; return; }
    const type = String.fromCharCode(h[156] || 0x30);
    if ("LKxg".includes(type)) {
      const size = oct(h, 124, 12);
      this.skip = Math.ceil(size / 512) * 512;
      this.meta = { type, buf: new Uint8Array(size), got: 0 };
      if (!size) this.#meta();
      return;
    }
    const a = { ...this.global, ...this.ext };
    const size = a.size ? +a.size : oct(h, 124, 12);
    // links and directories have no data, whatever the size field says
    this.skip = "0\x007".includes(type) || !"125634".includes(type) ? Math.ceil(size / 512) * 512 : 0;
    let name = str(h, 0, 100);
    // POSIX only: GNU tar ("ustar  ") keeps other fields in that place
    if (str(h, 257, 6) === "ustar") {
      const prefix = str(h, 345, 155);
      if (prefix) name = prefix + "/" + name;
    }
    name = this.longName ?? a.path ?? name;
    const link = this.longLink ?? a.linkpath ?? str(h, 157, 100);
    this.longName = this.longLink = null;
    this.ext = {};
    const uid = a.uid ? +a.uid : oct(h, 108, 8);
    const gid = a.gid ? +a.gid : oct(h, 116, 8);
    const mtime = Math.floor(a.mtime ? +a.mtime : oct(h, 136, 12));
    const entry: TarEntry = [name, type, oct(h, 100, 8) & 0o7777, uid, gid, mtime, size, this.pos, type === "1" || type === "2" ? link : ""];
    if (a[CAPABILITIES]) entry.push(a[CAPABILITIES]);
    this.entries.push(entry);
    if (!this.data) { this.pos += this.skip; this.skip = 0; }
  }
}

// unpack decompresses a layer as it streams in, hands the tar to
// write(chunk, at) and returns its index and size. The compressed layer is
// never in memory as a whole: for the 230 MB layer of python that halved the
// peak memory of the pull (~1 GB before).
async function unpack(stream: ReadableStream<Uint8Array>, mediaType: string | undefined, write: (chunk: Uint8Array, at: number) => void, unzstd: Unzstd | undefined) {
  const idx = new TarIndex();
  let at = 0;
  const put = (chunk: Uint8Array) => {
    write(chunk, at);
    at += chunk.length;
    idx.push(chunk);
  };
  const r = stream.getReader();
  let { done, value: first } = await r.read();
  first ??= new Uint8Array(0);
  const zstd = mediaType?.includes("zstd") || (first[0] === 0x28 && first[1] === 0xb5 && first[2] === 0x2f && first[3] === 0xfd);
  const gzip = !zstd && (mediaType?.includes("gzip") || (first[0] === 0x1f && first[1] === 0x8b));
  async function* chunks() {
    if (first!.length) yield first!;
    while (!done) {
      const next = await r.read();
      done = next.done;
      if (next.value) yield next.value;
    }
  }
  if (zstd) {
    if (!unzstd) throw new Error("the layer is compressed with zstd, and the store has no decoder for it (the option zstd)");
    await unzstd(chunks(), put);
  } else if (gzip) {
    const rest = new ReadableStream<Bytes>({
      start(c) { if (first!.length) c.enqueue(first as Bytes); if (done) c.close(); },
      async pull(c) {
        const { done, value } = await r.read();
        if (value) c.enqueue(value as Bytes);
        if (done) c.close();
      },
      cancel(why) { return r.cancel(why); },
    });
    const z = rest.pipeThrough(new DecompressionStream("gzip")).getReader();
    for (;;) {
      const { done, value } = await z.read();
      if (done) break;
      put(value);
    }
  } else {
    for await (const chunk of chunks()) put(chunk);
  }
  return { entries: idx.entries, size: at };
}

// batched collects chunks and hands them to write(bytes, at) a mebibyte at a
// time: a write to a file of OPFS takes Firefox ~0.5 ms however small it is,
// and a layer comes in thousands of chunks (82 MB of nginx: 2.3 s, now 0.1 s).
export function batched(write: (bytes: Uint8Array, at: number) => void, size = 1 << 20) {
  const buf = new Uint8Array(size);
  let n = 0;
  let at = 0;
  const flush = () => {
    if (n) write(buf.subarray(0, n), at);
    at += n;
    n = 0;
  };
  const push = (chunk: Uint8Array) => {
    for (let i = 0; i < chunk.length;) {
      const k = Math.min(size - n, chunk.length - i);
      buf.set(chunk.subarray(i, i + k), n);
      n += k;
      i += k;
      if (n === size) flush();
    }
  };
  return { push, flush };
}

/**
 * A regular file of an unpacked layer.
 * @param tar the data of the layer (files of the store)
 * @param path as in the tar, without a slash in front
 */
export async function layerFile(tar: Blob, path: string) {
  const idx = new TarIndex();
  while (!idx.done && idx.pos < tar.size) {
    idx.push(new Uint8Array(await tar.slice(idx.pos, idx.pos + (idx.meta ? idx.skip : 512)).arrayBuffer()));
    const e = idx.entries.pop();
    if (e?.[0].replace(/^\.?\//, "") === path && e[1] === "0") return tar.slice(e[7], e[7] + e[6]);
    if (!idx.meta) { idx.pos += idx.skip; idx.skip = 0; } // the data of another file
  }
  return null;
}

const fileName = (digest: string) => digest.replace(":", "-");

function write(handle: FileSystemSyncAccessHandle, bytes: Uint8Array, at: number) {
  if (handle.write(bytes, { at }) !== bytes.length) throw new DOMException("short write", "QuotaExceededError");
}

/**
 * The image store: in OPFS if the browser has it, else in memory.
 * @param o.directory in OPFS; also the prefix of the Web Locks
 * @param o.zstd
 *   unpacks a layer that is compressed with zstd, which no browser can. It may use the memory of a
 *   chunk again after write()
 */
export async function openStore({ directory = "webtux", zstd }: { directory?: string; zstd?: Unzstd } = {}): Promise<Store> {
  try {
    const root = await navigator.storage.getDirectory();
    const dir = await (await root.getDirectoryHandle(directory, { create: true })).getDirectoryHandle("layers", { create: true });
    // writing needs a sync access handle (dedicated workers only)
    if (syncHandles()) return new OPFSStore(dir, directory, zstd);
  } catch { /* no OPFS */ }
  return new MemoryStore(zstd);
}

class OPFSStore {
  declare dir: FileSystemDirectoryHandle;
  declare name: string;
  declare zstd: Unzstd | undefined;
  declare persistent: true;

  constructor(dir: FileSystemDirectoryHandle, name: string, zstd?: Unzstd) {
    this.dir = dir;
    this.name = name;
    this.zstd = zstd;
    this.persistent = true;
  }

  // files returns the files of a layer as handles, which other threads can open
  // (openData, openIndex).
  async files(digest: string) {
    const name = fileName(digest);
    const [index, data] = await Promise.all([this.dir.getFileHandle(name + ".tabfs"), this.dir.getFileHandle(name + ".tar")]);
    return { data, index };
  }

  // index returns the index of an unpacked layer (openIndex), or null when the
  // layer is not there. The tar must have the size that the index names: add
  // does not flush the files to disk (see there), so after a crash of the
  // system the index may be there without all of the tar.
  async index(digest: string) {
    try {
      const { data, index } = await this.files(digest);
      // a layer that comes in parts (parts.ts) has a tar of its full size from the start
      const whole = () => this.dir.getFileHandle(fileName(digest) + ".parts").then((f) => f.getFile()).then((f) => !f.size, () => true);
      return await openIndex(index, await data.getFile(), whole);
    } catch {
      return null;
    }
  }

  // add unpacks a layer, once for all tabs. fetch() returns the stream of
  // the compressed layer and verify() throws when its digest is wrong; the
  // index is written only after it passed, so a bad layer is never used.
  // Neither file is flushed: flush() waits until the disk has the data
  // (fsync), ~80 ms for the 83 MB tar of a layer of nginx, on the thread
  // that unpacks and before the pod can start. Without it, a crash of the
  // browser loses nothing (the system has the data), a crash of the system
  // may: index() then finds a tar that is too short and the layer is
  // pulled again.
  async add(digest: string, fetch: Fetch, verify: () => void, mediaType?: string) {
    const run = async () => {
      if (await this.index(digest)) return;
      const name = fileName(digest);
      const h = await (await this.dir.getFileHandle(name + ".tar", { create: true })).createSyncAccessHandle();
      let index;
      try {
        h.truncate(0);
        try {
          const out = batched((bytes, at) => write(h, bytes, at));
          index = await unpack(await fetch(), mediaType, out.push, this.zstd);
          out.flush();
          verify();
        } catch (e) {
          h.truncate(0); // give the room back, the layer has no index anyway
          throw e;
        }
      } finally {
        h.close();
      }
      const t = await (await this.dir.getFileHandle(name + ".tabfs", { create: true })).createSyncAccessHandle();
      try {
        t.truncate(0);
        write(t, indexFile(index), 0);
      } finally {
        t.close();
      }
    };
    return navigator.locks ? navigator.locks.request(unpackLock(this.name, digest), run) : run();
  }

  // use marks a layer as used by this worker until it ends, before the
  // pull reads its index: the garbage collection waits for that, or the pull
  // waits for the garbage collection and unpacks the layer again.
  async use(digest: string) {
    if (navigator.locks) {
      await new Promise<void>((granted) => navigator.locks.request(useLock(this.name, digest), { mode: "shared" }, () => {
        granted();
        return new Promise(() => {}); // until the worker ends
      }));
    }
    // The time of use only orders the garbage collection. Writing it (createWritable) would
    // slow down the opening of the layers, which goes on at the same time: 4 ms of an nginx
    // start on an M4. A pod that ends within the second leaves the time as it was.
    setTimeout(async () => {
      try {
        const w = await (await this.dir.getFileHandle(fileName(digest) + ".used", { create: true })).createWritable();
        await w.write(String(Date.now()));
        await w.close();
      } catch { /* another pod touches it right now */ }
    }, 1000);
  }

  // gc removes the least recently used layers that no pod uses, once they
  // take too much room. It returns the bytes it freed.
  async gc() { return await this.#gc(false) ?? 0; }

  // makeRoom removes all layers that no pod uses, because the storage is full.
  // It reports whether another try may find more room.
  async makeRoom() {
    const freed = await this.#gc(true);
    if (freed !== null) return freed > 0;
    // another worker does it: a pull unpacks several layers at once
    await navigator.locks.request(`${this.name}-image-gc`, {}, () => {});
    return true;
  }

  // null: another worker does it already
  async #gc(full: boolean): Promise<number | null> {
    if (!navigator.locks) return 0;
    // one tab at a time
    return navigator.locks.request(`${this.name}-image-gc`, { ifAvailable: true }, async (lock) => {
      if (!lock) return null;
      const layers = new Map<string, { size: number; used: number; forgotten: boolean; index: boolean }>(); // file name -> {size, used, forgotten, index}
      const get = (n: string) => layers.get(n) || layers.set(n, { size: 0, used: 0, forgotten: false, index: false }).get(n)!;
      for await (const [name, h] of this.dir.entries()) {
        const m = name.match(/^(.+)\.(tar|tabfs|have|json|used|forgotten)$/);
        if (!m || h.kind !== "file") continue;
        const f = await (h as FileSystemFileHandle).getFile();
        const l = get(m[1]);
        if (m[2] === "tar") l.size = f.size;
        if (m[2] === "tabfs" || m[2] === "have") l.index = true;
        if (m[2] === "forgotten") l.forgotten = true;
        else l.used = Math.max(l.used, f.lastModified);
      }
      // Layers that forget left to the pods that ran with them, and ones
      // without an index: a pull that broke off, or a layer of a linux/386
      // image that a version of 2026 pulled (it has a .json).
      let left = 0;
      for (const [name, l] of layers) {
        if ((l.forgotten || !l.index) && await removeLayer(this.name, this.dir, name)) { layers.delete(name); left += l.size; }
      }
      let total = 0;
      for (const l of layers.values()) total += l.size;
      const capacity = await imageFSCapacity();
      if (!full && total <= capacity * HIGH) return left;
      const goal = full ? total : total - capacity * LOW;
      console.info(`${this.name}: image garbage collection: ${full ? "no space left, deleting unused images" : `the image file system is at ${Math.round((total / capacity) * 100)} %, which is over the high threshold (${HIGH * 100} %). Trying to free ${goal} bytes down to the low threshold (${LOW * 100} %).`}`);
      let freed = 0;
      const now = Date.now();
      for (const [name, l] of [...layers].sort((a, b) => a[1].used - b[1].used)) {
        if (freed >= goal) break;
        if (!full && now - l.used < MIN_AGE) continue;
        // not while a pod runs with it, and not while a pull unpacks it
        if (await removeLayer(this.name, this.dir, name)) freed += l.size;
      }
      if (!full && freed < goal) console.warn(`${this.name}: image garbage collection freed ${freed} bytes, wanted ${goal}: the other layers are in use`);
      return left + freed;
    });
  }

  // layer opens the tar of an unpacked layer (openData).
  async layer(digest: string) {
    return openData((await this.files(digest)).data);
  }
}

export type { OPFSStore };
export type Store = OPFSStore | MemoryStore;

class MemoryStore {
  declare zstd: Unzstd | undefined;
  declare tars: Map<string, Bytes>;
  declare indexes: Map<string, Bytes>;
  declare persistent: false;

  constructor(zstd?: Unzstd) {
    this.zstd = zstd;
    this.tars = new Map();
    this.indexes = new Map();
    this.persistent = false;
  }

  async files(digest: string) {
    return { data: new Blob([this.tars.get(digest)!]), index: this.indexes.get(digest) };
  }

  async index(digest: string) {
    return this.indexes.has(digest) ? indexBytes(this.indexes.get(digest)!) : null;
  }

  // The layers go with the worker: nothing to collect.
  async use() {}
  async gc() { return 0; }
  async makeRoom() { return false; }

  async add(digest: string, fetch: Fetch, verify: () => void, mediaType?: string) {
    const chunks: Uint8Array[] = [];
    const index = await unpack(await fetch(), mediaType, (chunk) => chunks.push(chunk.slice()), this.zstd);
    verify();
    const tar = new Uint8Array(index.size);
    let off = 0;
    for (const c of chunks) { tar.set(c, off); off += c.length; }
    this.tars.set(digest, tar);
    this.indexes.set(digest, indexFile(index));
  }

  async layer(digest: string) {
    return { data: this.tars.get(digest) };
  }
}
