// The entries of a root file system in a tar (a minirootfs of Alpine, `docker export`), as
// cpio() of host/cpio.mjs takes them: an initramfs of a whole distribution for tests.
import fs from "node:fs";
import zlib from "node:zlib";

const dec = new TextDecoder();

/** @param {string} file .tar or .tar.gz  @returns entries for cpio(), parents first */
export function tarRoot(file) {
  let buf = fs.readFileSync(file);
  if (buf[0] === 0x1f && buf[1] === 0x8b) buf = zlib.gunzipSync(buf);
  const str = (at, n) => { const s = buf.subarray(at, at + n); const z = s.indexOf(0); return dec.decode(z < 0 ? s : s.subarray(0, z)); };
  const oct = (at, n) => parseInt(str(at, n).trim() || "0", 8);
  const byName = new Map();
  let longName = null, longLink = null, pax = {};
  for (let at = 0; at + 512 <= buf.length;) {
    if (buf[at] === 0) break;
    const size = oct(at + 124, 12), type = String.fromCharCode(buf[at + 156] || 48);
    const data = buf.subarray(at + 512, at + 512 + size);
    const next = at + 512 + ((size + 511) & ~511);
    if (type === "L") longName = str(at + 512, size);
    else if (type === "K") longLink = str(at + 512, size);
    else if (type === "x") {
      for (const m of dec.decode(data).matchAll(/\d+ ([^=]+)=([^\n]*)\n/g)) pax[m[1]] = m[2];
    }
    else if (type !== "g") {
      const prefix = str(at + 345, 155);
      let name = pax.path ?? longName ?? (prefix ? prefix + "/" : "") + str(at, 100);
      const link = pax.linkpath ?? longLink ?? str(at + 157, 100);
      longName = longLink = null; pax = {};
      name = name.replace(/^\.?\/+/, "").replace(/\/+$/, "");
      const e = { name, mode: oct(at + 100, 8) & 0o7777, uid: oct(at + 108, 8), gid: oct(at + 116, 8), mtime: oct(at + 136, 12) };
      if (name && name !== ".") {
        if (type === "5") byName.set(name, { ...e, dir: true });
        else if (type === "2") byName.set(name, { ...e, link });
        else if (type === "1") { const t = byName.get(link.replace(/^\.?\/+/, "")); if (t) byName.set(name, { ...t, name }); }
        else if (type === "0" || type === "7") byName.set(name, { ...e, data });
      }
    }
    at = next;
  }
  // parents before children, and a directory for every path that has none in the tar
  for (const name of [...byName.keys()]) {
    for (let i = name.indexOf("/"); i > 0; i = name.indexOf("/", i + 1)) {
      const dir = name.slice(0, i);
      if (!byName.has(dir)) byName.set(dir, { name: dir, dir: true });
    }
  }
  return [...byName.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}
