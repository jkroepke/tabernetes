// The host of tabfs (fs/tabfs of the kernel): the root file system of a pod without a
// protocol. The kernel gets the metadata of the image once, as an index that is copied into
// its memory at mount (buildIndex), and does every operation on names and attributes itself.
// Only file data crosses: reads of the layers go straight into the pages of the page cache
// (a readahead window per call), and pages that the pod wrote are kept here by inode and
// page when the kernel writes them back, so that it can reclaim them.
//
// No Node.js API in here.

const IRQ_TABFS = 6;
const ENOENT = 2, EIO = 5;
const S_IFMT = 0o170000, S_IFDIR = 0o040000, S_IFREG = 0o100000, S_IFLNK = 0o120000;
const HDR = 32, ENT = 48, MAGIC = 0x54414246, VERSION = 1;
const PAGE = 4096, CHUNK_PAGES = 16;

/**
 * The blobs that the indexes of one kernel point to: layers and files in memory.
 * A blob is {data: Uint8Array} or {readInto?(offset, dest): number, read(offset, length): Promise<Uint8Array>}.
 */
export class Blobs {
  constructor() { this.list = []; this.ids = new Map(); }
  add(key, blob) {
    let id = this.ids.get(key);
    if (id === undefined) { id = this.list.length; this.list.push(blob); this.ids.set(key, id); }
    return id;
  }
}

/**
 * The index of a tree for the kernel.
 * @param {Map<string, object>} files path without a leading slash -> {mode, uid, gid, mtime, size, key, target},
 *   as Tree of web/src/rootfs.js has them; key is "<layer id>:<offset>" or a key of mem
 * @param {object} o
 * @param {Blobs} o.blobs
 * @param {Map<string, object>} o.layers id -> layer ({readInto, read})
 * @param {Map<string, Uint8Array>} [o.mem]
 * @param {number} [o.size] bytes that statfs reports (0: the memory of the pod)
 * @param {string} [o.prefix] only what is below this directory, as the root
 * @returns {Uint8Array}
 */
export function buildIndex(files, o) {
  const { blobs, layers, mem } = o;
  const prefix = o.prefix ? o.prefix + "/" : "";
  // directories with their children; the root is ""
  const root = { e: files.get(o.prefix ?? "") ?? { mode: S_IFDIR | 0o755, uid: 0, gid: 0, mtime: 0 }, name: "", kids: [] };
  const dirs = new Map([["", root]]);
  let count = 1, nameBytes = 1;
  const paths = [];
  for (const p of files.keys()) if (p.startsWith(prefix) && p.length > prefix.length) paths.push(p);
  paths.sort();
  for (const full of paths) {
    const p = prefix ? full.slice(prefix.length) : full;
    const slash = p.lastIndexOf("/");
    const parent = dirs.get(slash < 0 ? "" : p.slice(0, slash));
    if (!parent) continue; // below something that is no directory
    const e = files.get(full), name = slash < 0 ? p : p.slice(slash + 1);
    const node = { e, name, kids: null };
    if ((e.mode & S_IFMT) === S_IFDIR) { node.kids = []; dirs.set(p, node); }
    parent.kids.push(node);
    count++;
    nameBytes += name.length * 3 + 1 + ((e.mode & S_IFMT) === S_IFLNK ? e.target.length * 3 + 1 : 0);
  }
  const names = HDR + count * ENT;
  const buf = new Uint8Array(names + nameBytes), v = new DataView(buf.buffer), enc = new TextEncoder();
  let at = names + 1, next = 1, bytes = 0; // string 0 is empty
  const str = (s) => {
    const off = at - names;
    at += enc.encodeInto(s, buf.subarray(at)).written + 1;
    return off;
  };
  const links = new Map(); // key of a file -> [first entry, entries]
  const blobOf = new Map();
  const put = (i, node) => {
    const o = HDR + i * ENT, e = node.e, fmt = e.mode & S_IFMT;
    const start = at;
    v.setUint32(o, node.name ? str(node.name) : 0, true);
    v.setUint16(o + 4, node.name ? at - start - 1 : 0, true);
    v.setUint16(o + 6, e.mode, true);
    v.setUint32(o + 8, e.uid, true);
    v.setUint32(o + 12, e.gid, true);
    v.setUint32(o + 16, e.mtime, true);
    let nlink = 1;
    if (fmt === S_IFDIR) {
      nlink = 2;
      for (const k of node.kids) if (k.kids) nlink++;
      v.setUint32(o + 28, node.kids.length, true); // the first child: below
    } else if (fmt === S_IFREG) {
      const key = e.key ?? "";
      const m = mem?.get(key);
      let blob, offset = 0;
      if (m) blob = blobs.add(m, { data: m });
      else {
        const colon = key.lastIndexOf(":"), id = key.slice(0, colon);
        blob = blobOf.get(id);
        if (blob === undefined) blobOf.set(id, blob = blobs.add(layers.get(id), layers.get(id)));
        offset = Number(key.slice(colon + 1));
        // the names of one file of a layer: hard links
        const l = links.get(key);
        if (l) l.push(o); else links.set(key, [o]);
      }
      v.setUint32(o + 24, blob, true);
      v.setUint32(o + 28, offset % 0x100000000, true);
      v.setUint32(o + 32, Math.floor(offset / 0x100000000), true);
      v.setUint32(o + 36, e.size % 0x100000000, true);
      v.setUint32(o + 40, Math.floor(e.size / 0x100000000), true);
      bytes += e.size;
    } else if (fmt === S_IFLNK) {
      const s = at;
      v.setUint32(o + 24, str(e.target), true);
      v.setUint32(o + 36, at - s - 1, true);
    }
    v.setUint32(o + 20, nlink, true);
  };
  // breadth first: the children of a directory are a range, in the order of their names
  const queue = [root];
  root.index = 0;
  put(0, root);
  for (let q = 0; q < queue.length; q++) {
    const d = queue[q];
    v.setUint32(HDR + d.index * ENT + 24, next, true);
    for (const k of d.kids) {
      k.index = next;
      put(next++, k);
      if (k.kids) queue.push(k);
    }
  }
  for (const l of links.values()) {
    if (l.length < 2) continue;
    const id = (l[0] - HDR) / ENT + 1;
    for (const o of l) { v.setUint32(o + 20, l.length, true); v.setUint32(o + 44, id, true); }
    bytes -= (l.length - 1) * (v.getUint32(l[0] + 36, true) + v.getUint32(l[0] + 40, true) * 0x100000000);
  }
  v.setUint32(0, MAGIC, true);
  v.setUint32(4, VERSION, true);
  v.setUint32(8, count, true);
  v.setUint32(12, names, true);
  v.setUint32(16, at, true);
  v.setUint32(20, bytes % 0x100000000, true);
  v.setUint32(24, Math.floor(bytes / 0x100000000), true);
  v.setUint32(28, Math.floor((o.size ?? 0) / 1024), true);
  return buf.subarray(0, at);
}

/**
 * @param {object} o
 * @param {Array<Uint8Array>} o.indexes what `index=<n>` of a mount names; more can be pushed while the kernel runs
 * @param {Blobs} o.blobs
 * @param {object} [o.stats] filled with {reads, later, bytes, stores, loads, drops, ms}
 * @returns the device for `devices` of boot() (kernel.mjs); its property `store` has the written pages
 */
export function tabfs({ indexes, blobs, stats }) {
  if (stats) Object.assign(stats, { reads: 0, later: 0, bytes: 0, stores: 0, loads: 0, drops: 0, ms: 0 });
  const store = new Map(); // inode -> Map(chunk -> {data, have})
  let scratch = new Uint8Array(64 * PAGE);
  const device = ({ memory, raise }) => {
    const done = []; // [token, errno]
    const finish = (token, errno) => { done.push([token, errno]); raise(IRQ_TABFS); };
    // the data goes to the segments; with one segment or a blob in memory without a copy between
    const scatter = (src, segs, n) => {
      const v = new DataView(memory.buffer, segs, n * 16), u8 = new Uint8Array(memory.buffer);
      let at = 0;
      for (let i = 0; i < n; i++) {
        const len = v.getUint32(i * 16 + 8, true);
        u8.set(src.subarray(at, at + len), v.getUint32(i * 16, true));
        at += len;
      }
    };
    return {
      tabfs_index(id, buf, len) {
        const index = indexes[id];
        if (!index) return -ENOENT;
        if (!len) return index.length;
        new Uint8Array(memory.buffer, buf, len).set(index.subarray(0, len));
        return 0;
      },
      tabfs_read(blob, lo, hi, segs, n, token) {
        const b = blobs.list[blob];
        if (!b) return -EIO;
        const t0 = stats ? performance.now() : 0;
        const offset = lo + hi * 0x100000000;
        const v = new DataView(memory.buffer, segs, n * 16);
        let total = 0;
        for (let i = 0; i < n; i++) total += v.getUint32(i * 16 + 8, true);
        let r = 1;
        try {
          if (b.data) scatter(b.data.subarray(offset, offset + total), segs, n);
          else if (b.readInto) {
            if (n === 1) b.readInto(offset, new Uint8Array(memory.buffer, v.getUint32(0, true), total));
            else {
              // one read of the layer for the window, not one per page
              if (scratch.length < total) scratch = new Uint8Array(total);
              const part = scratch.subarray(0, total);
              b.readInto(offset, part);
              scatter(part, segs, n);
            }
          } else {
            r = 0;
            b.read(offset, total).then((data) => { scatter(data, segs, n); finish(token, 0); },
              (e) => { console.error("tabfs:", e); finish(token, EIO); });
          }
        } catch (e) {
          console.error("tabfs:", e);
          r = -EIO;
        }
        if (stats) { stats.reads++; stats.bytes += total; if (!r) stats.later++; stats.ms += performance.now() - t0; }
        return r;
      },
      tabfs_done(statusPtr) {
        const d = done.shift();
        if (!d) return -1;
        new DataView(memory.buffer).setInt32(statusPtr, d[1], true);
        return d[0];
      },
      tabfs_store(ino, pgoff, page) {
        let f = store.get(ino);
        if (!f) store.set(ino, f = new Map());
        const c = Math.floor(pgoff / CHUNK_PAGES), i = pgoff % CHUNK_PAGES;
        let chunk = f.get(c);
        if (!chunk) f.set(c, chunk = { data: new Uint8Array(CHUNK_PAGES * PAGE), have: 0 });
        chunk.data.set(new Uint8Array(memory.buffer, page, PAGE), i * PAGE);
        chunk.have |= 1 << i;
        if (stats) stats.stores++;
      },
      tabfs_load(ino, pgoff, page) {
        const chunk = store.get(ino)?.get(Math.floor(pgoff / CHUNK_PAGES)), i = pgoff % CHUNK_PAGES;
        if (!chunk || !(chunk.have & (1 << i))) return 0;
        new Uint8Array(memory.buffer, page, PAGE).set(chunk.data.subarray(i * PAGE, (i + 1) * PAGE));
        if (stats) stats.loads++;
        return 1;
      },
      tabfs_drop(ino, from) {
        if (stats) stats.drops++;
        if (!from) { store.delete(ino); return; }
        const f = store.get(ino);
        if (!f) return;
        for (const [c, chunk] of f) {
          if (c * CHUNK_PAGES >= from) f.delete(c);
          else if ((c + 1) * CHUNK_PAGES > from) chunk.have &= (1 << (from - c * CHUNK_PAGES)) - 1;
        }
      },
    };
  };
  device.store = store;
  return device;
}
