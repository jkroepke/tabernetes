// The WebAssembly binary format, as far as snapshot.mjs and split.mjs need it.

// readLEB and readSLEB return [value, position after it].
export const readLEB = (b, p) => {
  let r = 0, s = 0, x;
  do { x = b[p++]; r += (x & 0x7f) * 2 ** s; s += 7; } while (x & 0x80);
  return [r, p];
};
export const readSLEB = (b, p) => {
  let r = 0n, s = 0n, x;
  do { x = b[p++]; r |= BigInt(x & 0x7f) << s; s += 7n; } while (x & 0x80);
  if (x & 0x40) r -= 1n << s;
  return [r, p];
};
export const uLEB = (n) => {
  const o = [];
  do { let x = n % 128; n = Math.floor(n / 128); if (n) x |= 0x80; o.push(x); } while (n);
  return Buffer.from(o);
};
export const sLEB = (n) => {
  n = BigInt(n);
  const o = [];
  for (;;) {
    const x = Number(n & 0x7fn);
    n >>= 7n;
    if ((n === 0n && !(x & 0x40)) || (n === -1n && x & 0x40)) { o.push(x); break; }
    o.push(x | 0x80);
  }
  return Buffer.from(o);
};
export const name = (s) => Buffer.concat([uLEB(Buffer.byteLength(s)), Buffer.from(s)]);
export const section = (id, body) => Buffer.concat([Buffer.from([id]), uLEB(body.length), body]);
export const custom = (n, body) => section(0, Buffer.concat([name(n), body]));
export const HEADER = Buffer.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]);

// sections returns [{id, name, body}] of a binary, name only of a custom
// section (id 0). The bodies are views; the one of a custom section starts
// after its name.
export function sections(b) {
  if (HEADER.compare(b, 0, 8)) throw new Error("not a wasm binary");
  const out = [];
  for (let p = 8; p < b.length;) {
    const id = b[p];
    const [size, q] = readLEB(b, p + 1);
    let from = q, n;
    if (id === 0) {
      const [len, at] = readLEB(b, q);
      n = b.subarray(at, at + len).toString();
      from = at + len;
    }
    out.push({ id, name: n, body: b.subarray(from, q + size) });
    p = q + size;
  }
  return out;
}
