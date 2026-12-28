// A persistent volume: a mount of tabfs whose files stay in three files of the embedder (in the
// browser: of the origin private file system, with sync access handles).
//
//   data      slots of 4096 bytes: the pages of the files, in no order
//   index[0], index[1]
//             the tree: path, type, mode, owner, time and size of every file, and for the pages
//             of a file their slots, as runs. Written in turn with a growing generation and a
//             checksum: a write that breaks off (a tab that closes) leaves the other one.
//
// Nothing of a file is in memory. The kernel gets the tree at the mount (filesIndex of
// ../host/tabfs.ts) and reads a page when a program does, through `blob`. A page that the kernel
// writes back comes to `store` and goes to a slot at once. commit() runs when the kernel hands
// over the tree at a sync: it writes the tree of that moment, with the slots that the pages have
// now.
//
// What makes the index on the disk true at any time: a slot that the last written index names
// is never written again. A page of such a slot that changes gets a new slot, and the old one is
// free once the next index is written. A page that was written since the last index is
// overwritten in place.
//
// No Node.js API in here.

import { modes } from "../host/tabfs.ts";
import type { ExportedFile, FileEntry, LayerBlob } from "../host/tabfs.ts";
import type { VolumeFileHandle, VolumeFiles } from "./public.ts";

/** An entry of the tree (see openVolume). "x": one that is not kept. */
type TreeEntry = [path: string, kind: string, ...any[]];
/** An index that load() has read. */
/** A file of a tree. One that never came with a layer has no place in it. */
export type TreeFile = Omit<ExportedFile, "blob" | "offset" | "backed"> & Partial<ExportedFile>;
interface LoadedIndex { gen: number; files: TreeEntry[]; runs: Uint32Array; slots: number }
/** A file of the index at the start: its place in the blob, in pages, and its runs (pgoff, slot, count). */
interface OldFile { start: number; pages: number; size: number; runs: Uint32Array; gone: boolean }

const PAGE = 4096;
const MAGIC = 0x4c4f5654, VERSION = 1, HDR = 32; // "TVOL"
const CHUNK = 1024; // pages per piece of the slot table of a file
// What a slot is for. One without any is free.
const USED = 1; // the index on the disk names it
const LIVE = 2; // a page that the kernel wrote back in this session
const OLD = 4; // of a file of the index at the start that is gone from the tree, but may still be open

const enc = new TextEncoder(), dec = new TextDecoder();

// FNV-1a over the bytes of an index behind its header
function checksum(b: Uint8Array, from: number) {
  let h = 0x811c9dc5;
  for (let i = from; i < b.length; i++) h = Math.imul(h ^ b[i], 0x01000193);
  return h >>> 0;
}

/** Whether one of the two indexes can be read: false for a volume that was never saved. */
export const isSaved = (index: VolumeFileHandle[]) => { try { return !!load(index); } catch { return false; } };

// The newest index that is whole: {gen, files, runs}, or null for a new volume. The first index that
// is ever written may break off; behind that one of the two is always whole, and when none is, the
// volume stays as it is: with a new tree, its files would be gone for good.
function load(handles: VolumeFileHandle[]) {
  let best: LoadedIndex | null = null, broken = 0;
  for (const h of handles) {
    const size = h.getSize();
    if (size) broken++;
    try {
      if (size < HDR) continue;
      const b = new Uint8Array(size);
      if (h.read(b, { at: 0 }) !== size) continue;
      const v = new DataView(b.buffer);
      if (v.getUint32(0, true) !== MAGIC || v.getUint32(4, true) !== VERSION) continue;
      const gen = v.getUint32(8, true) + v.getUint32(12, true) * 0x100000000;
      const json = v.getUint32(16, true), count = v.getUint32(20, true), at = HDR + ((json + 3) & ~3);
      if (at + count * 12 !== size || v.getUint32(28, true) !== checksum(b, HDR)) continue;
      if (best && best.gen >= gen) continue;
      best = { gen, files: JSON.parse(dec.decode(b.subarray(HDR, HDR + json))), runs: new Uint32Array(b.buffer, at, count * 3), slots: v.getUint32(24, true) };
    } catch { /* a broken one */ }
  }
  if (!best && broken === handles.length) throw new Error("the volume has no index that can be read");
  return best;
}

// the slots of the pages of one inode that the kernel wrote back
class Pages {
  chunks = new Map<number, Int32Array>();

  get(pgoff: number) {
    const c = this.chunks.get(Math.floor(pgoff / CHUNK));
    return c ? c[pgoff % CHUNK] : -1;
  }

  set(pgoff: number, slot: number) {
    const i = Math.floor(pgoff / CHUNK);
    let c = this.chunks.get(i);
    if (!c) this.chunks.set(i, c = new Int32Array(CHUNK).fill(-1));
    c[pgoff % CHUNK] = slot;
  }
}

/**
 * Opens a volume.
 * @param handles its files; empty ones are a new volume
 * @param o.onWarn the volume cannot be written (the storage is full)
 * @returns the volume:
 *   files     Map path -> entry for filesIndex(); the data of the files is in `blob`
 *   blob      the blob of that layer for tabfs
 *   store     where the kernel puts the pages that it writes back (a store of ../host/tabfs.ts)
 *   commit(entries)   with the tree that the kernel hands over at a sync: writes the index. Returns
 *             false when nothing changed.
 *   close()   closes the handles
 *   stats     {slots, free, generation, commits, writes, reads}
 */
export function openVolume({ data, index }: VolumeFiles, { onWarn = (m) => console.warn(m) }: { onWarn?: (message: string) => void } = {}) {
  const loaded = load(index);
  let gen = loaded?.gen ?? 0;
  let end = loaded ? Math.max(loaded.slots, Math.ceil(data.getSize() / PAGE)) : 0; // slots of the data file
  if (!loaded && data.getSize()) data.truncate(0);
  let state = new Uint8Array(Math.max(1024, end * 2));
  let free = 0, cursor = 0;
  const stats = { slots: end, free: 0, generation: gen, commits: 0, writes: 0, reads: 0 };

  // ---- the files of the index at the start: the kernel reads them through the blob ----

  // {start, pages: in the blob, in pages; size; runs: [pgoff, slot, count]...; gone}
  const olds: OldFile[] = [], byStart = new Map<number, OldFile>();
  const files = new Map<string, FileEntry>();
  {
    const firsts: string[] = []; // entry -> path, for the other names of a file
    let start = 0;
    // [path, "d", mode, uid, gid, mtime], and behind that: "l": the target, "h": the entry of the
    // first name of the file, "f": the size, its first run and how many it has
    for (const [path, kind, mode, uid, gid, mtime, x, first, count] of loaded?.files ?? []) {
      const e = { uid, gid, mtime };
      firsts.push(path);
      if (kind === "d") files.set(path, { ...e, mode: modes.S_IFDIR | mode });
      else if (kind === "l") files.set(path, { ...e, mode: modes.S_IFLNK | 0o777, target: x });
      else if (kind === "h") files.set(path, { ...e, mode: modes.S_IFREG | mode, link: firsts[x] });
      else if (kind === "f") {
        const size = x, runs = loaded!.runs.subarray(first * 3, (first + count) * 3), pages = Math.max(1, Math.ceil(size / PAGE));
        const old = { start, pages, size, runs, gone: false };
        for (let i = 0; i < runs.length; i += 3) state.fill(USED, runs[i + 1], runs[i + 1] + runs[i + 2]);
        olds.push(old);
        byStart.set(start, old);
        files.set(path, { ...e, mode: modes.S_IFREG | mode, offset: start * PAGE, size });
        start += pages;
      }
    }
  }
  if (!files.has("")) files.set("", { mode: modes.S_IFDIR | 0o777, uid: 0, gid: 0, mtime: 0 });
  const recount = () => {
    while (end && !state[end - 1]) end--;
    free = 0;
    for (let i = 0; i < end; i++) if (!state[i]) free++;
    stats.slots = end; stats.free = free;
  };
  recount();

  // the run of an old file that has page k, or the one after it: its place in runs
  const runOf = (runs: Uint32Array, k: number) => {
    let lo = 0, hi = runs.length / 3;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (runs[mid * 3] + runs[mid * 3 + 2] <= k) lo = mid + 1;
      else hi = mid;
    }
    return lo * 3;
  };

  // Fills dest from a slot. What the file does not have (a volume that was cut short) is zero.
  const readSlots = (dest: Uint8Array, slot: number) => {
    const got = data.read(dest, { at: slot * PAGE });
    if (got < dest.length) dest.fill(0, got);
    stats.reads++;
  };

  const blob = {
    /** bytes from `offset` of the blob, where a file of the index at the start has its pages */
    readInto(offset: number, dest: Uint8Array) {
      let lo = 0, hi = olds.length - 1;
      const page = Math.floor(offset / PAGE);
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (olds[mid].start <= page) lo = mid;
        else hi = mid - 1;
      }
      const old = olds[lo];
      if (!old || offset % PAGE) throw new Error(`volume: a read at ${offset}, where no file begins a page`);
      const { runs } = old;
      let k = page - old.start, at = 0, r = runOf(runs, k);
      while (at < dest.length) {
        const left = dest.length - at;
        if (r < runs.length && runs[r] <= k) {
          const skip = k - runs[r], n = Math.min(left, (runs[r + 2] - skip) * PAGE);
          readSlots(dest.subarray(at, at + n), runs[r + 1] + skip);
          at += n; k += Math.ceil(n / PAGE); r += 3;
        } else {
          // a hole of the file
          const n = r < runs.length ? Math.min(left, (runs[r] - k) * PAGE) : left;
          dest.fill(0, at, at + n);
          at += n; k += Math.ceil(n / PAGE);
        }
      }
      return dest.length;
    },
    read(offset: number, length: number) {
      const out = new Uint8Array(length);
      this.readInto(offset, out);
      return Promise.resolve(out);
    },
  };

  // ---- the pages that the kernel writes back ----

  const live = new Map<number, Pages>(); // inode -> Pages
  const over = new Map<string, Uint8Array>(); // "inode:page" -> the page, when the data file took no more
  let dirty = false, lastTree = "", noRoom = "";

  const release = (slot: number, what: number) => {
    if (!(state[slot] & what)) return;
    state[slot] &= ~what;
    if (!state[slot]) free++;
  };

  // A free slot: the one after the page before (a file that is written from its start is in one
  // run of the data file, and is read back with one read), else the next free one, else a new one
  // at the end.
  const alloc = (want: number) => {
    if (want >= 0 && want < end && !state[want]) { free--; return want; }
    if (free > 0) {
      for (let i = 0; i < end; i++) {
        const s = cursor + i < end ? cursor + i : cursor + i - end;
        if (!state[s]) { cursor = s + 1; free--; return s; }
      }
    }
    if (end === state.length) {
      const more = new Uint8Array(state.length * 2);
      more.set(state);
      state = more;
    }
    return end++;
  };

  const full = (e: unknown, ino: number, pgoff: number, page: Uint8Array) => {
    over.set(`${ino}:${pgoff}`, page.slice());
    if (!noRoom) {
      noRoom = `the storage takes no more data (${(e as Error | undefined)?.message || e}): what the containers write now stays in memory, and is lost when the machine ends before there is room again`;
      onWarn(`volume: ${noRoom}`);
    }
  };

  // The storage may have room again: the pages in memory go to slots now. True when none is left.
  const retry = () => {
    for (const [key, page] of [...over]) {
      const [ino, pgoff] = key.split(":");
      store.put(+ino, +pgoff, page);
      if (over.has(key)) return false;
    }
    noRoom = "";
    return true;
  };

  let slots = new Int32Array(64);
  const store = {
    puts(ino: number, mem: Uint8Array, addrs: ArrayLike<number>, pgoffs: ArrayLike<number>, n: number) {
      if (n > slots.length) slots = new Int32Array(n);
      let f = live.get(ino);
      if (!f) live.set(ino, f = new Pages());
      dirty = true;
      for (let i = 0; i < n; i++) {
        const cur = f.get(pgoffs[i]);
        if (cur >= 0 && state[cur] === LIVE) { slots[i] = cur; continue; }
        const s = alloc(i && pgoffs[i] === pgoffs[i - 1] + 1 ? slots[i - 1] + 1 : cur < 0 && pgoffs[i] ? f.get(pgoffs[i] - 1) + 1 || -1 : -1);
        if (cur >= 0) release(cur, LIVE);
        state[s] |= LIVE;
        f.set(pgoffs[i], s);
        slots[i] = s;
      }
      for (let i = 0; i < n;) {
        let j = i + 1;
        while (j < n && slots[j] === slots[j - 1] + 1 && addrs[j] === addrs[j - 1] + PAGE) j++;
        const bytes = mem.subarray(addrs[i], addrs[i] + (j - i) * PAGE);
        try {
          const wrote = data.write(bytes, { at: slots[i] * PAGE });
          if (wrote !== bytes.length) throw new Error(`wrote ${wrote} of ${bytes.length} bytes`);
          if (over.size) for (let k = i; k < j; k++) over.delete(`${ino}:${pgoffs[k]}`);
        } catch (e) {
          // the pages stay in memory, and the index stays as it is until they could be written
          for (let k = i; k < j; k++) {
            release(slots[k], LIVE);
            f.set(pgoffs[k], -1);
            full(e, ino, pgoffs[k], mem.subarray(addrs[k], addrs[k] + PAGE));
          }
        }
        stats.writes++;
        i = j;
      }
      stats.slots = end; stats.free = free;
    },
    gets(ino: number, mem: Uint8Array, addrs: ArrayLike<number>, pgoffs: ArrayLike<number>, n: number, found: Uint8Array | number[]) {
      const f = live.get(ino);
      if (!f && !over.size) return;
      for (let i = 0; i < n;) {
        const page = over.size ? over.get(`${ino}:${pgoffs[i]}`) : undefined;
        if (page) { mem.set(page, addrs[i]); found[i++] = 1; continue; }
        const s = f ? f.get(pgoffs[i]) : -1;
        if (s < 0) { i++; continue; }
        let j = i + 1;
        while (j < n && addrs[j] === addrs[j - 1] + PAGE && f!.get(pgoffs[j]) === s + j - i && !(over.size && over.has(`${ino}:${pgoffs[j]}`))) j++;
        readSlots(mem.subarray(addrs[i], addrs[i] + (j - i) * PAGE), s);
        found.fill(1, i, j);
        i = j;
      }
    },
    put(ino: number, pgoff: number, page: Uint8Array) {
      // one page of a view that is no memory of a kernel
      this.puts(ino, page, [0], [pgoff], 1);
    },
    get(ino: number, pgoff: number, dest: Uint8Array) {
      const found = [0];
      this.gets(ino, dest, [0], [pgoff], 1, found);
      return !!found[0];
    },
    cut(ino: number, from: number, layer?: LayerBlob, offset?: number) {
      dirty = true;
      // the inode is gone, or empty: the kernel reads nothing more of the file that it was at the start
      if (!from && layer === blob) { const old = byStart.get(offset! / PAGE); if (old) old.gone = true; }
      if (over.size) for (const key of over.keys()) { const [i, p] = key.split(":"); if (+i === ino && +p >= from) over.delete(key); }
      const f = live.get(ino);
      if (!f) return;
      for (const [c, chunk] of f.chunks) {
        if ((c + 1) * CHUNK <= from) continue;
        for (let i = Math.max(0, from - c * CHUNK); i < CHUNK; i++) if (chunk[i] >= 0) { release(chunk[i], LIVE); chunk[i] = -1; }
        if (c * CHUNK >= from) f.chunks.delete(c);
      }
      if (!from) live.delete(ino);
    },
  };

  // ---- the index ----

  // the runs of a file of the tree: the pages that the kernel wrote back, else what the file had at the start
  const runsOf = (e: TreeFile, old: OldFile | undefined, out: number[]) => {
    const f = live.get(e.ino), pages = Math.ceil(e.size / PAGE), backed = old ? Math.ceil(Math.min(e.backed!, e.size) / PAGE) : 0;
    const first = out.length;
    let r = 0, run = -1; // run: where the open run began in out
    for (let k = 0; k < pages; k++) {
      if (k % CHUNK === 0) {
        // nothing in this piece: a hole
        if (k >= backed && !f?.chunks.has(k / CHUNK)) { k += CHUNK - 1; run = -1; continue; }
      }
      let s = f ? f.get(k) : -1;
      if (s < 0 && k < backed) {
        const { runs } = old!;
        if (!(r < runs.length && runs[r] <= k && k < runs[r] + runs[r + 2])) r = runOf(runs, k);
        if (r < runs.length && runs[r] <= k) s = runs[r + 1] + k - runs[r];
      }
      if (s < 0) { run = -1; continue; }
      if (run >= 0 && out[run] + out[run + 2] === k && out[run + 1] + out[run + 2] === s) out[run + 2]++;
      else { run = out.length; out.push(k, s, 1); }
    }
    return [first / 3, (out.length - first) / 3];
  };

  /**
   * Writes the index of the tree that the kernel handed over: entries of {path, ino, mode, uid, gid,
   * mtime, size, from, offset, backed, target} (tabfs_export of ../host/tabfs.ts), in the same task, so
   * that no page comes between the tree and its slots. It throws when the storage does not take it: the
   * volume then stays as it was at the last one.
   */
  const commit = (entries: TreeFile[]) => {
    if (over.size && !retry()) throw new Error(noRoom);
    const tree: (TreeEntry | null)[] = [], runs: number[] = [], names = new Map<number, number>(), kept = new Set<OldFile>();
    for (const e of entries) {
      const kind = e.mode & modes.S_IFMT, meta = [e.mode & 0o7777, e.uid, e.gid, e.mtime];
      if (kind === modes.S_IFDIR) tree.push([e.path, "d", ...meta]);
      else if (kind === modes.S_IFLNK) tree.push([e.path, "l", ...meta, e.target]);
      else if (kind === modes.S_IFREG) {
        const first = names.get(e.ino);
        if (first !== undefined) { tree.push([e.path, "h", ...meta, first]); continue; }
        names.set(e.ino, tree.length);
        const old = e.from === blob ? byStart.get(e.offset! / PAGE) : undefined;
        if (old) kept.add(old);
        tree.push([e.path, "f", ...meta, e.size, ...runsOf(e, old, runs)]);
      } else tree.push(null); // a socket, a pipe: not kept, but the entry keeps the numbering of "h"
    }
    for (let i = 0; i < tree.length; i++) tree[i] ??= ["", "x"];
    const json = JSON.stringify(tree);
    if (!dirty && json === lastTree) return false;

    const text = enc.encode(json), at = HDR + ((text.length + 3) & ~3);
    const b = new Uint8Array(at + runs.length * 4), v = new DataView(b.buffer);
    b.set(text, HDR);
    new Uint32Array(b.buffer, at, runs.length).set(runs);
    v.setUint32(0, MAGIC, true);
    v.setUint32(4, VERSION, true);
    v.setUint32(8, (gen + 1) % 0x100000000, true);
    v.setUint32(12, Math.floor((gen + 1) / 0x100000000), true);
    v.setUint32(16, text.length, true);
    v.setUint32(20, runs.length / 3, true);
    v.setUint32(24, end, true);
    v.setUint32(28, checksum(b, HDR), true);
    // the pages first: an index must not be on the disk before what it names
    data.flush();
    const h = index[(gen + 1) % 2];
    const named = () => { for (let i = 0; i < runs.length; i += 3) for (let s = runs[i + 1], e = s + runs[i + 2]; s < e; s++) state[s] |= USED; };
    try {
      if (h.write(b, { at: 0 }) !== b.length) throw new Error("the storage took the index only in part");
      h.truncate(b.length);
      h.flush();
    } catch (e) {
      // It may be on the disk all the same, and then it is the newest one: what it names stays as it is,
      // like what the one before it names.
      named();
      throw e;
    }
    gen++;
    dirty = false;
    lastTree = json;

    // What the slots are for now. The slots of the index before this one are free unless this one
    // names them too.
    for (let i = 0; i < end; i++) state[i] &= LIVE;
    named();
    // A file of the start that is gone from the tree may still be open, and the kernel reads it
    // from the slots that it had, until it says that the inode is gone.
    for (const old of olds) {
      if (old.gone || kept.has(old)) continue;
      for (let i = 0; i < old.runs.length; i += 3) for (let s = old.runs[i + 1], e = s + old.runs[i + 2]; s < e; s++) state[s] |= OLD;
    }
    const before = end;
    recount();
    if (cursor > end) cursor = 0;
    if (before - end >= 256 || (!end && before)) try { data.truncate(end * PAGE); } catch { /* it stays longer */ }
    stats.generation = gen; stats.commits++;
    return true;
  };

  return {
    files, blob, store, commit, stats,
    close() { for (const h of [data, ...index]) { try { h.close(); } catch { /* closed */ } } },
  };
}
