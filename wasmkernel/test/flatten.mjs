#!/usr/bin/env node
// Writes the merged file system of an image (test/pull.sh) as one tar, like `docker export`:
// what tools/pod-bench of v86 takes as an image.
//   flatten.mjs <image dir> <out.tar>
import fs from "node:fs";
import { loadImage, rootTree } from "./image.mjs";
import { modes } from "../../web/src/rootfs.js";

const enc = new TextEncoder();

/** @param image of loadImage; extra: files beside the image (rootTree) */
export function flatten(image, out, extra = {}) {
const { tree, storage } = rootTree(image, extra);
const fd = fs.openSync(out, "w");
function header(name, e, type, size, link = "") {
  const h = Buffer.alloc(512);
  const put = (s, at, n) => h.set(enc.encode(s).subarray(0, n), at);
  const oct = (v, at, n) => put(v.toString(8).padStart(n - 1, "0"), at, n - 1);
  put(name, 0, 100);
  oct(e.mode & 0o7777, 100, 8); oct(e.uid, 108, 8); oct(e.gid, 116, 8); oct(size, 124, 12); oct(e.mtime, 136, 12);
  h.fill(32, 148, 156);
  put(type, 156, 1); put(link, 157, 100); put("ustar\0" + "00", 257, 8);
  let sum = 0;
  for (const b of h) sum += b;
  put(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8);
  return h;
}
const pad = (n) => Buffer.alloc((512 - (n % 512)) % 512);
function long(type, text) {
  const data = Buffer.from(text + "\0");
  fs.writeSync(fd, header("././@LongLink", { mode: 0o644, uid: 0, gid: 0, mtime: 0 }, type, data.length));
  fs.writeSync(fd, data); fs.writeSync(fd, pad(data.length));
}
for (const p of [...tree.files.keys()].sort()) {
  const e = tree.files.get(p), fmt = e.mode & modes.S_IFMT;
  const name = fmt === modes.S_IFDIR ? p + "/" : p;
  if (fmt !== modes.S_IFDIR && fmt !== modes.S_IFREG && fmt !== modes.S_IFLNK) continue;
  if (Buffer.byteLength(name) > 100) long("L", name);
  if (fmt === modes.S_IFLNK && Buffer.byteLength(e.target) > 100) long("K", e.target);
  if (fmt === modes.S_IFDIR) fs.writeSync(fd, header(name, e, "5", 0));
  else if (fmt === modes.S_IFLNK) fs.writeSync(fd, header(name, e, "2", 0, e.target));
  else {
    const colon = e.key.lastIndexOf(":"), layer = image.layers.get(e.key.slice(0, colon));
    const data = Buffer.alloc(e.size);
    if (storage.mem.has(e.key)) data.set(storage.mem.get(e.key));
    else if (e.size) fs.readSync(layer.fd, data, 0, e.size, Number(e.key.slice(colon + 1)));
    fs.writeSync(fd, header(name, e, "0", e.size));
    fs.writeSync(fd, data); fs.writeSync(fd, pad(e.size));
  }
}
fs.writeSync(fd, Buffer.alloc(1024));
fs.closeSync(fd);
}

if (process.argv[1] === import.meta.filename) {
  const [dir, out] = process.argv.slice(2);
  flatten(loadImage(dir), out);
}
