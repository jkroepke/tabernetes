// SPDX-License-Identifier: MIT
// Makes the memory that a module imports a shared one: shared.mjs <in.wasm> <out.wasm> [nodata].
// wasm-ld does that only when every object, the core library too, was built with atomics.
import fs from "node:fs";
const b = fs.readFileSync(process.argv[2]);
let at = 8;
const u = () => { let v = 0, s = 0, x; do { x = b[at++]; v += (x & 127) * 2 ** s; s += 7; } while (x & 128); return v; };
const leb = (v) => { const o = []; do { const x = v % 128; v = Math.floor(v / 128); o.push(v ? x | 128 : x); } while (v); return o; };
const out = [b.subarray(0, 8)];
while (at < b.length) {
  const start = at, id = b[at++], len = u(), body = at;
  // the module of another CPU of the same kernel: the first one has written the data
  if (process.argv[4] === "nodata" && (id === 11 || id === 12)) { at = body + len; continue; }
  if (id !== 2) { at = body + len; out.push(b.subarray(start, at)); continue; }
  const parts = [];
  for (let n = u(), from = body; ; n--) {
    if (!n) { parts.push(b.subarray(from, at)); break; }
    for (let k = 0; k < 2; k++) { const l = u(); at += l; }
    const kind = b[at++];
    if (kind === 0) u();
    else if (kind === 1) { if (b[at++] === 0x64 || b[at - 1] === 0x63) u(); if (u() & 1) { u(); } u(); }
    else if (kind === 3) at += 2;
    else {
      parts.push(b.subarray(from, at));
      const flags = u(), min = u();
      if (flags & 1) u();
      parts.push(Uint8Array.from([3, ...leb(min), ...leb(65536)]));
      from = at;
    }
  }
  const sec = Buffer.concat(parts);
  out.push(Uint8Array.from([2, ...leb(sec.length)]), sec);
}
const r = Buffer.concat(out);
new WebAssembly.Module(r);
fs.writeFileSync(process.argv[3], r);
