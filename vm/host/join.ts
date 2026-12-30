// SPDX-License-Identifier: MIT
// One module with the functions of many pages (cpu/src/ahead.rs, "Joined pages"). A jump between them stays in
// the instance, and where the cells of a page had its target before, it is a direct call.
//
// All modules of the JIT have the same types and imports and one function, so the bodies go behind each other as
// they are, but for the calls of the next module (`next_module` in cpu/src/jit.rs). Such a call has the
// place of a cell in a local, and the cell has the number of the block, the slot, and the number of the function here:
//
//   local.get E  i32.load cells+12  local.get E  i32.load16_u cells+8  (return_)call_indirect
//
// It becomes a br_table on that number, with a call for each known target, and the indirect call for all others.

/** A page: the module that it has, and the places in the list of the pages that its jumps went to. */
export interface JoinedPage { code: Uint8Array; targets: number[] }

const CALL = 0x10, CALL_INDIRECT = 0x11, RETURN_CALL = 0x12, RETURN_CALL_INDIRECT = 0x13;
const BLOCK = 2, END = 0x0b, BR = 0x0c, BR_IF = 0x0d, BR_TABLE = 0x0e, GET = 0x20, LOAD = 0x28, LOAD16 = 0x2f, CONST = 0x41, NE = 0x47, AND = 0x71;
const FULL = 64;

const leb = (v: number) => {
  const out: number[] = [];
  for (; v > 127; v >>>= 7) out.push(v & 127 | 128);
  out.push(v);
  return out;
};
const sleb = (v: number) => {
  const out: number[] = [];
  for (; v > 63; v >>= 7) out.push(v & 127 | 128);
  out.push(v);
  return out;
};
const section = (id: number, bytes: number[]) => [id, ...leb(bytes.length), ...bytes];

/** Reads a number at `at`: its value, and where it ends. */
function number(b: Uint8Array, at: number): [number, number] {
  let v = 0;
  for (let shift = 0; ; shift += 7) {
    const c = b[at++];
    v += (c & 127) * 2 ** shift;
    if (c < 128) return [v, at];
  }
}

/** The sections of a module by their number: where the content begins and ends. */
function sections(code: Uint8Array) {
  const out: [number, number][] = [];
  for (let at = 8; at < code.length;) {
    const id = code[at], [size, from] = number(code, at + 1);
    out[id] = [from, from + size];
    at = from + size;
  }
  return out;
}

/** The calls of the next module in a body: where the load of the function's slot begins, the call, and what it loads. */
function calls(body: Uint8Array) {
  const out: { at: number; end: number; local: number; cell: number; tail: boolean }[] = [];
  for (let end = 3; end <= body.length; end++) {
    const op = body[end - 3];
    if (body[end - 1] !== 0 || body[end - 2] !== 0 || (op !== CALL_INDIRECT && op !== RETURN_CALL_INDIRECT)) continue;
    // both offsets have one to five bytes
    for (let size = 1; size <= 5; size++) {
      const at = end - 3 - size - 4;
      if (at < 0 || body[at] !== GET || body[at + 2] !== LOAD16 || body[at + 3] !== 1) continue;
      const [cell, stop] = number(body, at + 4), local = body[at + 1], block = [GET, local, LOAD, 2, ...leb(cell + 4)];
      if (stop !== end - 3 || at < block.length || block.some((b, i) => body[at - block.length + i] !== b)) continue;
      out.push({ at, end, local, cell, tail: op === RETURN_CALL_INDIRECT });
      break;
    }
  }
  return out;
}

/** A call that looks at the number of the function first. The arguments are on the stack. n: how many functions there are. */
function direct(call: Uint8Array, { local, cell, tail }: ReturnType<typeof calls>[number], targets: number[], n: number, full: number) {
  const get = [GET, local, LOAD16, 1, ...leb(cell + 2)], out: number[] = [];
  // the table: by the number, or by its last bits, as many as tell the targets apart
  let size = n + 1;
  if (n > full) for (size = 8; new Set(targets.map((t) => t + 1 & size - 1)).size < targets.length;) size *= 2;
  const other = targets.length, table = Array(size).fill(other);
  targets.forEach((t, k) => { table[n > full ? t + 1 & size - 1 : t + 1] = k; });
  // types: 0 is the one of the functions, 2 has the arguments as results, too
  if (!tail) out.push(BLOCK, 0);
  for (let k = 0; k <= other; k++) out.push(BLOCK, 2);
  out.push(...get);
  if (n > full) out.push(CONST, ...sleb(size - 1), AND);
  out.push(BR_TABLE, ...leb(size), ...table.flatMap(leb), ...leb(other));
  targets.forEach((t, k) => {
    out.push(END);
    if (n > full) out.push(...get, CONST, ...sleb(t + 1), NE, BR_IF, ...leb(other - k - 1));
    out.push(tail ? RETURN_CALL : CALL, ...leb(t));
    if (!tail) out.push(BR, ...leb(other - k));
  });
  out.push(END, ...call);
  if (!tail) out.push(END);
  return out;
}

function concat(parts: ArrayLike<number>[]) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/**
 * The module: page i is its export i + 1, which is also the number in the cells.
 * @param full with so many functions at most, a table has all of their numbers
 */
export function join(pages: JoinedPage[], full = FULL): Uint8Array<ArrayBuffer> {
  const n = pages.length, count = leb(n), first = pages[0].code, [, types, imports] = sections(first);
  const bodies = pages.map(({ code, targets }) => {
    // one function, whose body is all that follows its size
    const [from, end] = sections(code)[10], body = code.subarray(number(code, from + 1)[1], end);
    if (!targets.length) return [leb(body.length), body];
    const parts: ArrayLike<number>[] = [];
    let at = 0;
    for (const call of calls(body)) {
      parts.push(body.subarray(at, call.at), direct(body.subarray(call.at, call.end), call, targets, n, full));
      at = call.end;
    }
    parts.push(body.subarray(at));
    return [leb(parts.reduce((n, p) => n + p.length, 0)), ...parts];
  }).flat();
  const names = pages.flatMap((_, i) => {
    const name = [...String(i + 1)].map((c) => c.charCodeAt(0));
    return [name.length, ...name, 0, ...leb(i)];
  });
  const args = [5, 0x7f, 0x7e, 0x7f, 0x7f, 0x7f];
  return concat([
    first.subarray(0, 8),
    section(1, [first[types[0]] + 1, ...first.subarray(types[0] + 1, types[1]), 0x60, ...args, ...args]),
    section(2, [...first.subarray(...imports)]),
    section(3, [...count, ...pages.map(() => 0)]),
    section(7, [...count, ...names]),
    [10, ...leb(count.length + bodies.reduce((n, p) => n + p.length, 0)), ...count],
    ...bodies,
  ]);
}
