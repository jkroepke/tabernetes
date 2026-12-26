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

// dataSection has the memory as active segments, without the blocks that are
// zero anyway.
export function dataSection(mem) {
  const BLOCK = 4096, segments = [];
  for (let at = 0; at < mem.length; at += BLOCK) {
    if (!mem.subarray(at, at + BLOCK).some((x) => x)) continue;
    const last = segments[segments.length - 1];
    if (last && last.end === at) last.end = at + BLOCK;
    else segments.push({ start: at, end: at + BLOCK });
  }
  for (const s of segments) while (!mem[s.end - 1]) s.end--;
  return { count: segments.length, body: activeSegments(mem, segments) };
}

export function activeSegments(mem, segments) {
  if (segments.length > 100_000) throw new Error(`too many data segments for V8: ${segments.length}`);
  return Buffer.concat([uLEB(segments.length), ...segments.flatMap(({ start, end }) =>
    [Buffer.from([0x00, 0x41]), sLEB(start), Buffer.from([0x0b]), uLEB(end - start), mem.subarray(start, end)])]);
}

// memory reads the active segments of a data section back.
export function memory(body, size) {
  const mem = Buffer.alloc(size);
  let [n, p] = readLEB(body, 0), at, len;
  for (; n > 0; n--) {
    if (body[p] !== 0 || body[p + 1] !== 0x41) throw new Error("unexpected data segment");
    [at, p] = readSLEB(body, p + 2);
    [len, p] = readLEB(body, p + 1); // after end
    body.copy(mem, Number(at), p, p + len);
    p += len;
  }
  return mem;
}

// importCount returns how many functions the binary imports: they have the
// first numbers. Go imports nothing else.
export function importCount(secs) {
  const b = secs.find((s) => s.id === 2).body;
  const [n, start] = readLEB(b, 0);
  for (let i = 0, p = start; i < n; i++) {
    for (let k = 0; k < 2; k++) { const [len, q] = readLEB(b, p); p = q + len; }
    if (b[p++] !== 0) throw new Error("Go imports something else than functions");
    p = readLEB(b, p)[1];
  }
  return n;
}

// functionNames returns the names of the functions, without the imports.
export function functionNames(secs) {
  const b = secs.find((s) => s.name === "name")?.body;
  if (!b) throw new Error("the binary has no names (go build -ldflags=-s)");
  const names = [], imports = importCount(secs);
  for (let p = 0; p < b.length;) {
    const id = b[p];
    let [size, q] = readLEB(b, p + 1), n, i, len;
    p = q + size;
    if (id !== 1) continue;
    [n, q] = readLEB(b, q);
    for (; n > 0; n--) {
      [i, q] = readLEB(b, q);
      [len, q] = readLEB(b, q);
      if (i >= imports) names[i - imports] = b.subarray(q, q + len).toString();
      q += len;
    }
  }
  return names;
}
