// The comparison to 9p (pod-bench.mjs, MOUNT=erofs): the root of a pod as an erofs image
// that has only the metadata and reads the file data from a tar in place, on block devices of
// the host (host/blk.mjs), with overlayfs and a tmpfs above. For the test, the merged tree of
// the image is written as one tar (flatten) and mkfs.erofs --tar=i (erofs-utils 1.7+) makes
// the metadata; a page would write both from the index of the layers.
// Needs an init that mounts this root: erofs-init.sh. Node.js only.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { flatten } from "./flatten.mjs";

export function erofsRoot(image, extra, o = {}) {
  const cache = process.env.EROFS_CACHE ?? path.join(os.tmpdir(), "wasmkernel-erofs");
  fs.mkdirSync(cache, { recursive: true });
  const key = crypto.createHash("sha256").update(JSON.stringify([image.manifest.layers.map((l) => l.digest), extra])).digest("hex").slice(0, 16);
  const tar = path.join(cache, key + ".tar"), meta = path.join(cache, key + ".erofs");
  if (!fs.existsSync(meta)) {
    flatten(image, tar, extra);
    execFileSync("mkfs.erofs", ["--tar=i", meta, tar], { stdio: "ignore" });
  }
  const stats = image.stats;
  const file = (name) => {
    const fd = fs.openSync(name, "r"), size = fs.fstatSync(fd).size;
    const mem = o.read === "memory" ? fs.readFileSync(name) : null;
    const pread = (offset, dest) => {
      const t = performance.now();
      let n;
      if (mem) { const part = mem.subarray(offset, offset + dest.length); dest.set(part); n = part.length; }
      else n = fs.readSync(fd, dest, 0, dest.length, offset);
      if (n < dest.length) dest.fill(0, n);
      stats.reads++; stats.bytes += n; stats.ms += performance.now() - t;
      return n;
    };
    // the kernel reads the device in pages: the size is rounded up, the rest reads as zero
    return {
      size: Math.ceil(size / 4096) * 4096, readOnly: true,
      read: o.read === "async" ? async (offset, dest) => { const b = new Uint8Array(dest.length); pread(offset, b); return b; } : pread,
    };
  };
  return { devices: [file(meta), file(tar)] };
}
