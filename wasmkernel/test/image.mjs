// An image that test/pull.sh fetched, as the tests need it: the layers as indexed tar files
// (like the store of wasmkernel/api/layers.mjs).
// Node.js only.
import fs from "node:fs";
import path from "node:path";

const dec = new TextDecoder();
const str = (b, off, len) => { let end = off; while (end < off + len && b[end]) end++; return dec.decode(b.subarray(off, end)); };
const oct = (b, off, len) => parseInt(str(b, off, len).trim() || "0", 8);

// the entries of a tar, as TarIndex of layers.mjs lists them
export function tarIndex(fd, size) {
  const entries = [], h = Buffer.alloc(512);
  let pos = 0, longName = null, longLink = null, ext = {};
  const meta = (n) => { const b = Buffer.alloc(n); fs.readSync(fd, b, 0, n, pos); return b; };
  while (pos + 512 <= size) {
    fs.readSync(fd, h, 0, 512, pos);
    pos += 512;
    if (h.every((x) => x === 0)) break;
    const type = String.fromCharCode(h[156] || 0x30);
    let n = oct(h, 124, 12);
    if ("LKx".includes(type)) {
      const b = meta(n);
      if (type === "L") longName = str(b, 0, n);
      else if (type === "K") longLink = str(b, 0, n);
      else for (const l of dec.decode(b).split("\n")) { const m = l.match(/^\d+ ([^=]+)=(.*)$/s); if (m) ext[m[1]] = m[2]; }
      pos += Math.ceil(n / 512) * 512;
      continue;
    }
    if (ext.size) n = +ext.size;
    let name = str(h, 0, 100);
    if (str(h, 257, 6) === "ustar") { const prefix = str(h, 345, 155); if (prefix) name = prefix + "/" + name; }
    name = longName ?? ext.path ?? name;
    const link = longLink ?? ext.linkpath ?? str(h, 157, 100);
    const data = "0\x007".includes(type);
    entries.push([name, type, oct(h, 100, 8) & 0o7777, ext.uid ? +ext.uid : oct(h, 108, 8), ext.gid ? +ext.gid : oct(h, 116, 8),
      Math.floor(ext.mtime ? +ext.mtime : oct(h, 136, 12)), n, pos, type === "1" || type === "2" ? link : ""]);
    if (data) pos += Math.ceil(n / 512) * 512;
    longName = longLink = null; ext = {};
  }
  return entries;
}

/**
 * @param {string} dir of test/pull.sh
 * @param {object} [o]
 * @param {"sync"|"async"|"memory"} [o.read] sync: pread into the destination, like a read-only
 *   sync access handle of OPFS; async: only promises, like Blob reads; memory: the tar in memory
 */
export function loadImage(dir, o = {}) {
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8"));
  const config = JSON.parse(fs.readFileSync(path.join(dir, "config.json"), "utf8"));
  const layers = new Map(), indexes = [], stats = { reads: 0, bytes: 0, ms: 0 };
  for (const l of manifest.layers) {
    const id = l.digest.replace("sha256:", ""), file = path.join(dir, id + ".tar");
    const fd = fs.openSync(file, "r"), size = fs.fstatSync(fd).size;
    const idxFile = file + ".index.json";
    let entries;
    if (fs.existsSync(idxFile)) entries = JSON.parse(fs.readFileSync(idxFile, "utf8"));
    else {
      // the files of the tests run side by side: another one must not read half of it
      const part = `${idxFile}.${process.pid}`;
      fs.writeFileSync(part, JSON.stringify(entries = tarIndex(fd, size)));
      fs.renameSync(part, idxFile);
    }
    const mem = o.read === "memory" ? fs.readFileSync(file) : null;
    const pread = (dest, offset) => {
      const t = performance.now();
      const n = mem ? (dest.set(mem.subarray(offset, offset + dest.length)), dest.length) : fs.readSync(fd, dest, 0, dest.length, offset);
      stats.reads++; stats.bytes += n; stats.ms += performance.now() - t;
      return n;
    };
    const layer = { read: async (offset, length) => { const b = new Uint8Array(length); pread(b, offset); return b; }, size, fd, file };
    if (o.read !== "async") layer.readInto = (offset, dest) => pread(dest, offset);
    layers.set(id, layer);
    indexes.push([id, entries]);
  }
  return { manifest, config: config.config ?? {}, layers, indexes, stats };
}

export { tabfsRoot } from "./pod.mjs";
