// The host of tabfs (fs/tabfs of the kernel): the root file system of a pod without a
// protocol. The kernel gets the metadata at mount: an index per layer of the image
// (layerIndex, made once per layer) and one of the files of the pod (filesIndex), copied into
// its memory. It merges them itself, a directory at a time when it is first looked into,
// and does every operation on names and attributes itself.
// Only file data crosses: reads of the layers go straight into the pages of the page cache
// (a readahead window per call), and pages that the pod wrote go to a store when the kernel
// writes them back, so that it can reclaim them: memoryStore here, or the store that a mount
// brings (a persistent volume: api/volume.ts).
//
// No Node.js API in here.

import type { DeviceContext } from "./types.ts";

const IRQ_TABFS = 6;
const ENOENT = 2, EIO = 5;
const S_IFMT = 0o170000, S_IFDIR = 0o040000, S_IFREG = 0o100000, S_IFLNK = 0o120000;
export const modes = { S_IFMT, S_IFDIR, S_IFREG, S_IFLNK };
const HDR = 40, ENT = 48, MAGIC = 0x54414246, VERSION = 2;
const PAGE = 4096, CHUNK_PAGES = 16;

const WHITEOUT = ".wh.", OPAQUE = ".wh..wh..opq";
const OPAQUE_FLAG = 1, IMPLICIT_FLAG = 2;
const enc = new TextEncoder(), dec = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/**
 * The name of a file, or the target of a link, as a string. For Linux it is bytes, and not always
 * UTF-8: a byte that is not part of any becomes a surrogate of its own, U+DC80 to U+DCFF (the
 * "surrogateescape" of Python), so two names stay two, and putName gives the bytes back.
 */
export function nameOf(b: Uint8Array) {
  try { return dec.decode(b); } catch { /* below */ }
  let s = "";
  for (let i = 0; i < b.length;) {
    const n = b[i] < 0x80 ? 1 : b[i] < 0xe0 ? 2 : b[i] < 0xf0 ? 3 : 4;
    try {
      s += dec.decode(b.subarray(i, i + n));
      i += n;
    } catch {
      s += String.fromCharCode(0xdc00 + b[i++]);
    }
  }
  return s;
}

// the bytes of a name of nameOf into b: how many
function putName(s: string, b: Uint8Array) {
  if (s.isWellFormed()) return enc.encodeInto(s, b).written;
  let at = 0;
  for (const c of s) {
    const x = c.codePointAt(0)!;
    if (x >= 0xdc80 && x <= 0xdcff) b[at++] = x - 0xdc00;
    else at += enc.encodeInto(c, b.subarray(at)).written;
  }
  return at;
}

/** The metadata of a file. size, offset: of its data in the blob. caps: its capabilities in hex */
interface Meta { mode: number; uid: number; gid: number; mtime: number; size?: number; offset?: number; target?: string; caps?: string }
/** One object for all names of a file: how many there are, and the number of the first one. */
interface LinkCount { count: number; first: number }
/** at: where its entry is in the index */
interface Node { name: string; e: Meta; kids?: Map<string, Node>; flags?: number; link?: LinkCount; at?: number }
type Dir = Node & Required<Pick<Node, "kids" | "flags">>;

const dir = (name: string, e: Meta, implicit?: boolean): Dir => ({ name, e, kids: new Map(), flags: implicit ? IMPLICIT_FLAG : 0 });

// Puts a directory where the layer has nothing yet, or something else: a whiteout, or a file that it
// replaces. What the layers below have there is gone then, so the directory is opaque.
function putDir(parent: Dir, name: string, e: Meta, implicit?: boolean) {
  const d = dir(name, e, implicit);
  if (parent.kids.has(name)) d.flags = OPAQUE_FLAG;
  parent.kids.set(name, d);
  return d;
}

// the directory of a path in the tree of nodes, made on the way (as "implicit": no entry of its own)
function parentOf(root: Dir, path: string): [Dir, string] {
  let d = root, from = 0;
  for (;;) {
    const slash = path.indexOf("/", from);
    if (slash < 0) return [d, path.slice(from)];
    const name = path.slice(from, slash);
    from = slash + 1;
    if (!name || name === ".") continue;
    let k = d.kids.get(name);
    if (!k?.kids) k = putDir(d, name, { mode: S_IFDIR | 0o755, uid: 0, gid: 0, mtime: 0 }, true);
    d = k as Dir;
  }
}

// The index of a tree of nodes {name, e: {mode, uid, gid, mtime, size, offset, target, caps}, kids, flags, link}:
// breadth first, so that the children of a directory are a range of entries. link is one object for all
// names of a file (newLink).
const newLink = (): LinkCount => ({ count: 0, first: 0 });
function encode(root: Dir, size = 0) {
  let count = 0, nameBytes = 1;
  const queue: Dir[] = [root];
  for (let q = 0; q < queue.length; q++) {
    const d = queue[q];
    for (const k of d.kids.values()) {
      nameBytes += k.name.length * 3 + 1 + (k.e.target ? k.e.target.length * 3 + 1 : 0) + (k.e.caps ? k.e.caps.length + 1 : 0);
      if (k.kids) queue.push(k as Dir);
      if (k.link) k.link.count++;
    }
    count += d.kids.size;
  }
  count++;
  const names = HDR + count * ENT;
  const buf = new Uint8Array(names + nameBytes), v = new DataView(buf.buffer);
  let at = names + 1, next = 1, bytes = 0; // string 0 is empty
  const str = (s: string) => {
    const off = at - names;
    at += putName(s, buf.subarray(at)) + 1;
    return off;
  };
  const put = (i: number, node: Node) => {
    const o = HDR + i * ENT, e = node.e, fmt = e.mode & S_IFMT;
    node.at = o;
    if (node.name) {
      const start = at;
      v.setUint32(o, str(node.name), true);
      v.setUint16(o + 4, at - start - 1, true);
    }
    v.setUint16(o + 6, e.mode, true);
    v.setUint32(o + 8, e.uid, true);
    v.setUint32(o + 12, e.gid, true);
    v.setUint32(o + 16, e.mtime, true);
    if (fmt === S_IFDIR) {
      v.setUint32(o + 20, node.flags!, true);
      v.setUint32(o + 28, node.kids!.size, true); // the first child: when its children are written
    } else if (fmt === S_IFREG) {
      const { link } = node;
      // all names of a file have the number of the first one here, which may be another than in
      // the tar: a directory comes before the ones below it
      if (!link?.first) bytes += e.size!;
      if (link?.count! > 1) v.setUint32(o + 44, link!.first ||= i + 1, true);
      v.setUint32(o + 20, link ? link.count : 1, true);
      if (e.caps) v.setUint32(o + 24, str(e.caps), true);
      v.setUint32(o + 28, e.offset! % 0x100000000, true);
      v.setUint32(o + 32, Math.floor(e.offset! / 0x100000000), true);
      v.setUint32(o + 36, e.size! % 0x100000000, true);
      v.setUint32(o + 40, Math.floor(e.size! / 0x100000000), true);
    } else if (fmt === S_IFLNK) {
      const s = at;
      v.setUint32(o + 24, str(e.target!), true);
      v.setUint32(o + 36, at - s - 1, true);
    }
  };
  put(0, root);
  for (let q = 0; q < queue.length; q++) {
    const d = queue[q];
    v.setUint32(d.at! + 24, next, true);
    for (const k of d.kids.values()) put(next++, k);
  }
  v.setUint32(0, MAGIC, true);
  v.setUint32(4, VERSION, true);
  v.setUint32(8, count, true);
  v.setUint32(12, names, true);
  v.setUint32(16, at, true);
  v.setUint32(20, bytes % 0x100000000, true);
  v.setUint32(24, Math.floor(bytes / 0x100000000), true);
  v.setUint32(28, Math.floor(size / 1024), true);
  return buf.slice(0, at);
}

/** [name, type, perm, uid, gid, mtime, size, offset, link, capabilities in hex?] */
export type TarEntry = [string, string, number, number, number, number, number, number, string, string?];

/**
 * The index of one layer of an image, made once (when the layer is pulled) and kept beside it.
 * The kernel merges the layers of a pod itself, with their whiteouts and opaque directories.
 * @param entries of the tar index of the layer (vm/api/layers.ts)
 */
export function layerIndex(entries: TarEntry[]) {
  const root = dir("", { mode: S_IFDIR | 0o755, uid: 0, gid: 0, mtime: 0 }, true);
  const find = (path: string) => {
    let d = root;
    for (const name of path.split("/")) {
      if (!name || name === ".") continue;
      d = d?.kids?.get(name) as Dir;
    }
    return d;
  };
  for (const [path, type, perm, uid, gid, mtime, size, offset, link, caps] of entries) {
    const [parent, name] = parentOf(root, path.endsWith("/") ? path.slice(0, -1) : path);
    if (!name || name === ".") {
      if (type === "5" && parent === root) { root.e = { mode: S_IFDIR | perm, uid, gid, mtime }; root.flags &= ~IMPLICIT_FLAG; }
      continue;
    }
    if (name === OPAQUE) { parent.flags |= OPAQUE_FLAG; continue; }
    if (name.startsWith(WHITEOUT)) {
      const gone = name.slice(WHITEOUT.length);
      const own = parent.kids.get(gone);
      if (!own) parent.kids.set(gone, { name: gone, e: { mode: 0, uid: 0, gid: 0, mtime: 0 } });
      else if (own.kids) own.flags = OPAQUE_FLAG; // the directory of this layer is a new one
      continue;
    }
    const meta = { uid, gid, mtime };
    switch (type) {
      case "0": case "\0": case "7":
        parent.kids.set(name, { name, e: { ...meta, mode: S_IFREG | perm, size, offset, caps } });
        break;
      case "1": { // one more name of a file of this layer
        const target = find(link);
        if (!target?.e.mode || target.kids) break;
        // the names of a symlink or a pipe are inodes of their own here
        const node: Node = { name, e: { ...target.e } };
        if ((target.e.mode & S_IFMT) === S_IFREG) node.link = target.link ??= newLink();
        parent.kids.set(name, node);
        break;
      }
      case "2":
        parent.kids.set(name, { name, e: { ...meta, mode: S_IFLNK | 0o777, target: link } });
        break;
      case "5": {
        const old = parent.kids.get(name);
        if (old?.kids) { old.e = { ...meta, mode: S_IFDIR | perm }; old.flags! &= ~IMPLICIT_FLAG; }
        else putDir(parent, name, { ...meta, mode: S_IFDIR | perm });
        break;
      }
      case "6":
        parent.kids.set(name, { name, e: { ...meta, mode: 0o010000 | perm } });
        break;
      // character and block devices: devtmpfs provides /dev
    }
  }
  return encode(root);
}

/** Looks a path up in the index of a layer, without following links. size and offset are those of a regular file, else 0. */
export function findInIndex(index: Uint8Array, path: string): { offset: number; size: number } | null {
  const v = new DataView(index.buffer, index.byteOffset, index.length), names = v.getUint32(12, true);
  const u64 = (at: number) => v.getUint32(at, true) + v.getUint32(at + 4, true) * 0x100000000;
  let o = HDR; // the entry of the root
  for (const part of path.split("/")) {
    if ((v.getUint16(o + 6, true) & S_IFMT) !== S_IFDIR) return null;
    const name = enc.encode(part), end = HDR + (v.getUint32(o + 24, true) + v.getUint32(o + 28, true)) * ENT;
    const is = (at: number) => {
      if (v.getUint16(at + 4, true) !== name.length) return false;
      const from = names + v.getUint32(at, true);
      let i = name.length;
      while (i && index[from + i - 1] === name[i - 1]) i--;
      return !i;
    };
    o = HDR + v.getUint32(o + 24, true) * ENT;
    while (o < end && !is(o)) o += ENT;
    if (o >= end) return null;
  }
  const fmt = v.getUint16(o + 6, true) & S_IFMT;
  if (!fmt) return null; // a whiteout
  return fmt === S_IFREG ? { offset: u64(o + 28), size: u64(o + 36) } : { offset: 0, size: 0 };
}

/** Whether a name in the index of a layer has one of these texts in it, in any directory. */
export function nameInIndex(index: Uint8Array, texts: string[]): boolean {
  const names = new DataView(index.buffer, index.byteOffset, index.length).getUint32(12, true);
  // a copy: TextDecoder does not take shared memory
  const all = new TextDecoder("latin1").decode(index.slice(names));
  return texts.some((t) => all.includes(t));
}

/** A file for filesIndex: with its data, or with the place of it in a blob, or with another name of the same file. */
export interface FileEntry {
  mode: number;
  uid?: number;
  gid?: number;
  mtime?: number;
  data?: Uint8Array | string;
  target?: string;
  implicit?: boolean;
  opaque?: boolean;
  link?: string;
  offset?: number;
  size?: number;
}

/**
 * The index and the blob of files that are in memory: what the page puts into the root of a pod
 * beside the image (the pod as JSON, /etc/hosts, the volumes). It is the top layer of the mount.
 * @param files path -> {mode, uid, gid, mtime, data?: Uint8Array|string, target?};
 *   a directory that has no entry, or one with implicit: true, has the attributes of the layers below;
 *   a file with {offset, size} instead of data is in a blob that the caller has (the one returned is empty then),
 *   one with {link: path} is one more name of the file of that path, which comes before it
 * @param size bytes that statfs reports as the size of the file system (0: the memory)
 */
export function filesIndex(files: Map<string, FileEntry> | Record<string, FileEntry>, size = 0) {
  const root = dir("", { mode: S_IFDIR | 0o755, uid: 0, gid: 0, mtime: 0 }, true);
  const parts: Uint8Array[] = [];
  let total = 0;
  for (const [path, f] of files instanceof Map ? files : Object.entries(files)) {
    const [parent, name] = parentOf(root, path);
    const e: Meta = { mode: f.mode, uid: f.uid ?? 0, gid: f.gid ?? 0, mtime: f.mtime ?? 0, target: f.target };
    const fmt = f.mode & S_IFMT;
    if (!name) {
      // "": the root itself
      if (fmt === S_IFDIR) { root.e = e; root.flags = f.opaque ? OPAQUE_FLAG : 0; }
      continue;
    }
    if (fmt === S_IFDIR) {
      const old = parent.kids.get(name);
      if (old?.kids) { old.e = e; old.flags = f.opaque ? OPAQUE_FLAG : 0; }
      else { const d = dir(name, e, f.implicit); if (f.opaque) d.flags |= OPAQUE_FLAG; parent.kids.set(name, d); }
      continue;
    }
    if (fmt === S_IFREG && f.link !== undefined) {
      // one more name of a file that came before
      const [dir1, name1] = parentOf(root, f.link), first = dir1.kids.get(name1);
      if (first && !first.kids && (first.e.mode & S_IFMT) === S_IFREG) {
        parent.kids.set(name, { name, e: { ...first.e }, link: first.link ??= newLink() });
        continue;
      }
      e.offset = 0; e.size = 0;
    } else if (fmt === S_IFREG && f.offset !== undefined) {
      e.offset = f.offset; e.size = f.size;
    } else if (fmt === S_IFREG) {
      const data = typeof f.data === "string" ? enc.encode(f.data) : f.data ?? new Uint8Array(0);
      e.offset = total; e.size = data.length;
      parts.push(data);
      total += data.length;
    }
    parent.kids.set(name, { name, e });
  }
  const data = new Uint8Array(total);
  let at = 0;
  for (const p of parts) { data.set(p, at); at += p.length; }
  return { index: encode(root, size), blob: { data } };
}

/** Where the pages go that the kernel writes back: memoryStore, or the store that a mount brings. */
export interface PageStore {
  /** keeps a page (a view of the memory of the kernel: copy it) */
  put?(ino: number, pgoff: number, page: Uint8Array): void;
  /** fills dest with a page that it has: true, else false */
  get?(ino: number, pgoff: number, dest: Uint8Array): boolean;
  /**
   * forgets the pages of an inode from page `from` on; blob and offset: where the file had its data at the
   * mount, for a store that keeps the layer of the mount too
   */
  cut(ino: number, from: number, blob?: LayerBlob, offset?: number): void;
  // For several pages of an inode that the kernel hands over at once, instead of put and get. pgoffs and addrs
  // are arrays of the caller that it reuses, mem is the memory of the kernel.
  puts?(ino: number, mem: Uint8Array, addrs: Float64Array, pgoffs: Uint32Array, n: number): void;
  /** found[i] = 1 for a page that it filled */
  gets?(ino: number, mem: Uint8Array, addrs: Float64Array, pgoffs: Uint32Array, n: number, found: Uint8Array): void;
}

/** The pages that a kernel wrote back, in the memory of the host: the store of a mount that brings none. */
export function memoryStore() {
  const files = new Map<number, Map<number, { data: Uint8Array; have: number }>>(); // inode -> Map(chunk -> {data, have})
  return {
    files,
    put(ino: number, pgoff: number, page: Uint8Array) {
      let f = files.get(ino);
      if (!f) files.set(ino, f = new Map());
      const c = Math.floor(pgoff / CHUNK_PAGES), i = pgoff % CHUNK_PAGES;
      let chunk = f.get(c);
      if (!chunk) f.set(c, chunk = { data: new Uint8Array(CHUNK_PAGES * PAGE), have: 0 });
      chunk.data.set(page, i * PAGE);
      chunk.have |= 1 << i;
    },
    get(ino: number, pgoff: number, dest: Uint8Array) {
      const chunk = files.get(ino)?.get(Math.floor(pgoff / CHUNK_PAGES)), i = pgoff % CHUNK_PAGES;
      if (!chunk || !(chunk.have & (1 << i))) return false;
      dest.set(chunk.data.subarray(i * PAGE, (i + 1) * PAGE));
      return true;
    },
    cut(ino: number, from: number) {
      if (!from) { files.delete(ino); return; }
      const f = files.get(ino);
      if (!f) return;
      for (const [c, chunk] of f) {
        if (c * CHUNK_PAGES >= from) f.delete(c);
        else if ((c + 1) * CHUNK_PAGES > from) chunk.have &= (1 << (from - c * CHUNK_PAGES)) - 1;
      }
    },
    /** the pages of an inode: calls each(pgoff, page) */
    pages(ino: number, each: (pgoff: number, page: Uint8Array) => void) {
      for (const [c, chunk] of files.get(ino) ?? []) {
        for (let i = 0; i < CHUNK_PAGES; i++) if (chunk.have & (1 << i)) each(c * CHUNK_PAGES + i, chunk.data.subarray(i * PAGE, (i + 1) * PAGE));
      }
    },
  };
}

/**
 * The data of a layer: all of it, or a way to read it (a layer of the image store). With has, readInto is only
 * for the bytes that it says yes to (a layer that is still on its way, ../api/parts.ts).
 */
export interface LayerBlob {
  data?: Uint8Array;
  read?(offset: number, length: number): Promise<Uint8Array>;
  readInto?(offset: number, dest: Uint8Array): number;
  has?(offset: number, length: number): boolean;
}
/**
 * A layer of a mount. Without `index`, it has size and into: the index is then read straight into the memory
 * of the kernel (a file of the image store) and is never in the memory of the host.
 */
export interface MountLayer {
  index?: Uint8Array;
  size?: number;
  into?(dest: Uint8Array): void;
  blob: LayerBlob;
}
/** A file of a tree that the kernel hands over. */
export interface ExportedFile {
  path: string;
  ino: number;
  mode: number;
  uid: number;
  gid: number;
  mtime: number;
  size: number;
  target?: string;
  /** the number of the blob that has its data, and the blob: of a file that came with a layer */
  blob: number;
  from?: LayerBlob;
  offset: number;
  /** the bytes that it still has of the layer */
  backed: number;
}
export interface TabfsStats {
  reads: number; later: number; bytes: number; stores: number; loads: number; drops: number; ms: number;
  storeCalls?: number; exports?: number;
}
export interface TabfsOptions {
  /** what `index=<n>` of a mount names: the layers, the top one first; more can be pushed while the kernel runs */
  mounts: (MountLayer[] | null)[];
  /**
   * by the number of a mount: where its written pages go instead of the memory of the host. Needs a kernel with
   * tabfs_put (`device.mountStores` says so once the kernel runs); an older one keeps all pages in memory.
   */
  stores?: PageStore[];
  /** filled */
  stats?: TabfsStats;
  /**
   * a mount with the option `export` hands over its tree at every sync of the guest (a persistent volume), in the
   * order of a walk, the root ("") first; `file(entry)` of the device reads one. When it returns a number, that is
   * the errno with which the sync failed (syncfs)
   */
  onExport?: (id: number, entries: ExportedFile[]) => unknown;
  /** the kernel could not hand over a tree: nothing of what was written since the last one is in it */
  onExportFailed?: (id: number, errno: number) => void;
}

/**
 * @returns the device for `devices` of boot() (kernel.ts); its property `store` has the written pages
 *   that are in memory, `changed` the inodes that were written or cut since the embedder last replaced the set
 */
export function tabfs({ mounts, stores = [], stats, onExport, onExportFailed }: TabfsOptions) {
  if (stats) Object.assign(stats, { reads: 0, later: 0, bytes: 0, stores: 0, loads: 0, drops: 0, ms: 0 });
  const blobs: (LayerBlob | null)[] = [null], ids = new Map<LayerBlob, number>(); // the blobs by the number that the kernel knows; 0: a file that has none
  const inMemory = memoryStore();
  const storeOf = (id: number) => stores[id] ?? inMemory;
  const addrs = new Float64Array(64), pgoffs = new Uint32Array(64), found = new Uint8Array(64);
  // Addresses come from the kernel as i32: above 2 GiB they are negative, hence `>>> 0`.
  const device = ({ memory, raise }: DeviceContext) => {
    const done: [number, number][] = []; // [token, errno]
    const finish = (token: number, errno: number) => { done.push([token, errno]); raise(IRQ_TABFS); };
    // The kernel asks only for bytes that the file has: with less, the pages would show what was
    // in them before.
    const full = (got: number, want: number) => { if (got !== want) throw new Error(`a layer is too short: read ${got} of ${want} bytes`); };
    // the data goes to the segments
    const scatter = (src: Uint8Array, total: number, segs: number, n: number) => {
      full(Math.min(src.length, total), total);
      const v = new DataView(memory.buffer, segs >>> 0, n * 16), u8 = new Uint8Array(memory.buffer);
      let at = 0;
      for (let i = 0; i < n; i++) {
        const len = v.getUint32(i * 16 + 8, true);
        u8.set(src.subarray(at, at + len), v.getUint32(i * 16, true));
        at += len;
      }
    };
    const trees = new Map<number, ExportedFile[]>(); // mount -> the entries of the tree that the kernel hands over right now
    // the records of a part of a tree; a parent is one of the entries before, also of the parts before
    const records = (entries: ExportedFile[], buf: number, len: number, n: number) => {
      const v = new DataView(memory.buffer, buf >>> 0, len), u8 = new Uint8Array(memory.buffer, buf >>> 0, len);
      const u64 = (at: number) => v.getUint32(at, true) + v.getUint32(at + 4, true) * 0x100000000;
      for (let i = 0, at = 0; i < n; i++) {
        const parent = v.getUint32(at, true), nl = v.getUint32(at + 56, true), namelen = nl & 0xffff, linklen = v.getUint32(at + 60, true);
        const name = nameOf(u8.slice(at + 64, at + 64 + namelen));
        const e: ExportedFile = {
          path: parent === 0xffffffff ? "" : entries[parent].path ? `${entries[parent].path}/${name}` : name,
          ino: v.getUint32(at + 4, true), mode: v.getUint32(at + 8, true), uid: v.getUint32(at + 12, true), gid: v.getUint32(at + 16, true),
          mtime: u64(at + 20), blob: v.getUint32(at + 28, true), offset: u64(at + 32), backed: u64(at + 40), size: u64(at + 48),
        };
        if (linklen) e.target = nameOf(u8.slice(at + 64 + namelen, at + 64 + namelen + linklen));
        if (e.blob) e.from = blobs[e.blob]!;
        entries.push(e);
        at += 64 + ((namelen + linklen + 3) & ~3);
      }
    };
    // The pages of a readahead window mostly follow each other in the memory of the kernel too:
    // every such run is read straight into it, without a copy between.
    const direct = (b: LayerBlob, offset: number, v: DataView, n: number) => {
      const u8 = new Uint8Array(memory.buffer);
      for (let i = 0; i < n;) {
        const addr = v.getUint32(i * 16, true);
        let len = v.getUint32(i * 16 + 8, true), j = i + 1;
        while (j < n && v.getUint32(j * 16, true) === addr + len) len += v.getUint32(j++ * 16 + 8, true);
        full(b.readInto!(offset, u8.subarray(addr, addr + len)), len);
        offset += len;
        i = j;
      }
    };
    // the pages that the kernel names in a list of [address u64, page u32, flag u32]
    const list = (pages: number, n: number) => {
      const v = new DataView(memory.buffer, pages >>> 0, n * 16);
      for (let i = 0; i < n; i++) {
        addrs[i] = v.getUint32(i * 16, true) + v.getUint32(i * 16 + 4, true) * 0x100000000;
        pgoffs[i] = v.getUint32(i * 16 + 8, true);
      }
      return v;
    };
    const putAll = (s: PageStore, ino: number, pages: number, n: number) => {
      const u8 = new Uint8Array(memory.buffer);
      list(pages, n);
      if (s.puts) s.puts(ino, u8, addrs, pgoffs, n);
      else for (let i = 0; i < n; i++) s.put!(ino, pgoffs[i], u8.subarray(addrs[i], addrs[i] + PAGE));
      if (s === inMemory) device.changed.add(ino);
      if (stats) { stats.stores += n; stats.storeCalls = (stats.storeCalls || 0) + 1; }
    };
    const cut = (s: PageStore, ino: number, from: number) => {
      if (s === inMemory) device.changed.add(ino);
      if (stats) stats.drops++;
      s.cut(ino, from);
    };
    return {
      tabfs_index(id: number, layer: number, buf: number, len: number) {
        const l = mounts[id]?.[layer];
        if (!l) return -ENOENT;
        if (!len) return l.index ? l.index.length : l.size!;
        const dest = new Uint8Array(memory.buffer, buf >>> 0, len);
        if (l.index) dest.set(l.index.subarray(0, len));
        else l.into!(dest);
        // the index is the same for every pod; the number of its blob is of this kernel
        let blob = ids.get(l.blob);
        if (blob === undefined) { blob = blobs.length; blobs.push(l.blob); ids.set(l.blob, blob); }
        new DataView(memory.buffer, buf >>> 0, len).setUint32(32, blob, true);
        return 0;
      },
      tabfs_read(blob: number, lo: number, hi: number, segs: number, n: number, token: number) {
        const b = blobs[blob];
        if (!b) return -EIO;
        const t0 = stats ? performance.now() : 0;
        const offset = (lo >>> 0) + hi * 0x100000000;
        const v = new DataView(memory.buffer, segs >>> 0, n * 16);
        let total = 0;
        for (let i = 0; i < n; i++) total += v.getUint32(i * 16 + 8, true);
        let r = 1;
        try {
          if (b.data) scatter(b.data.subarray(offset, offset + total), total, segs, n);
          else if (b.readInto && (!b.has || b.has(offset, total))) direct(b, offset, v, n);
          else {
            r = 0;
            b.read!(offset, total).then((data) => scatter(data, total, segs, n)).then(() => finish(token, 0),
              (e) => { console.error("tabfs:", e); finish(token, EIO); });
          }
        } catch (e) {
          console.error("tabfs:", e);
          r = -EIO;
        }
        if (stats) { stats.reads++; stats.bytes += total; if (!r) stats.later++; stats.ms += performance.now() - t0; }
        return r;
      },
      tabfs_done(statusPtr: number) {
        const d = done.shift();
        if (!d) return -1;
        new DataView(memory.buffer).setInt32(statusPtr >>> 0, d[1], true);
        return d[0];
      },
      // the pages of one writeback of an inode of a mount
      tabfs_put(id: number, ino: number, pages: number, n: number) {
        device.mountStores = true;
        putAll(storeOf(id), ino, pages, n);
        return 0;
      },
      // a readahead window of an inode that has pages in the store: fills those, and sets their flag
      tabfs_get(id: number, ino: number, pages: number, n: number) {
        const s = storeOf(id), u8 = new Uint8Array(memory.buffer), v = list(pages, n);
        let got = 0;
        if (s.gets) {
          found.fill(0, 0, n);
          s.gets(ino, u8, addrs, pgoffs, n, found);
          for (let i = 0; i < n; i++) if (found[i]) { v.setUint32(i * 16 + 12, 1, true); got++; }
        } else {
          for (let i = 0; i < n; i++) if (s.get!(ino, pgoffs[i], u8.subarray(addrs[i], addrs[i] + PAGE))) { v.setUint32(i * 16 + 12, 1, true); got++; }
        }
        if (stats) stats.loads += got;
        return 0;
      },
      // blob, lo, hi: where the file of the inode had its data at the mount
      tabfs_cut(id: number, ino: number, from: number, blob: number, lo: number, hi: number) {
        const s = storeOf(id);
        if (s === inMemory) device.changed.add(ino);
        if (stats) stats.drops++;
        s.cut(ino, from >>> 0, blob ? blobs[blob]! : undefined, (lo >>> 0) + (hi >>> 0) * 0x100000000);
        return 0;
      },
      // a kernel of before tabfs_put: it does not say which mount an inode is of
      tabfs_store(ino: number, pgoff: number, page: number) {
        inMemory.put(ino, pgoff, new Uint8Array(memory.buffer, page >>> 0, PAGE));
        device.changed.add(ino);
        if (stats) stats.stores++;
      },
      tabfs_stores(ino: number, pages: number, n: number) { putAll(inMemory, ino, pages, n); return 0; },
      tabfs_load(ino: number, pgoff: number, page: number) {
        if (!inMemory.get(ino, pgoff, new Uint8Array(memory.buffer, page >>> 0, PAGE))) return 0;
        if (stats) stats.loads++;
        return 1;
      },
      tabfs_drop(ino: number, from: number) { cut(inMemory, ino, from >>> 0); },
      // The tree of a mount with the option export, at a sync of the guest: in parts, the last one with
      // tabfs_export. A kernel of before v7.3.11-tabernetes-wasm.8 has only that one, with all of it.
      tabfs_export_part(id: number, buf: number, len: number, n: number) {
        let entries = trees.get(id);
        if (!entries) trees.set(id, entries = []);
        records(entries, buf, len, n);
        return 0;
      },
      tabfs_export(id: number, buf: number, len: number, n: number) {
        const entries = trees.get(id) ?? [];
        trees.delete(id);
        records(entries, buf, len, n);
        if (stats) stats.exports = (stats.exports || 0) + 1;
        const errno = onExport?.(id, entries);
        return typeof errno === "number" ? -errno : 0;
      },
      tabfs_export_fail(id: number, err: number) {
        trees.delete(id);
        onExportFailed?.(id, -err);
      },
    };
  };
  device.store = inMemory.files;
  device.changed = new Set<number>();
  device.mountStores = false;
  /**
   * The data of a file of an exported tree of a mount without a store of its own, as it was at the last
   * sync of the guest: what its layer has of it, and over that the pages that the guest wrote.
   */
  device.file = async (e: ExportedFile) => {
    const out = new Uint8Array(e.size), n = Math.min(e.backed, e.size), b = blobs[e.blob];
    if (n && b) {
      let got = n;
      if (b.data) out.set(b.data.subarray(e.offset, e.offset + n));
      else if (b.readInto) got = b.readInto(e.offset, out.subarray(0, n));
      else {
        const data = await b.read!(e.offset, n);
        got = data.length;
        out.set(data);
      }
      if (got !== n) throw new Error(`a layer is too short: read ${got} of ${n} bytes`);
    }
    inMemory.pages(e.ino, (pgoff, page) => {
      const at = pgoff * PAGE;
      if (at < e.size) out.set(page.subarray(0, Math.min(PAGE, e.size - at)), at);
    });
    return out;
  };
  return device;
}
