// The tables that Go has about its functions (pclntab and funcdata): names,
// lines, and which words of a stack frame are pointers. See runtime/symtab.go
// and cmd/link/internal/ld/pcln.go of Go.
//
// mem is the memory of the program. Its addresses are below 4 GiB.

const u32 = (mem, p) => mem.readUInt32LE(p), u64 = (mem, p) => Number(mem.readBigUInt64LE(p));

// goTables finds the tables: {address, length} of each slice, and the start
// and the end of the others.
export function goTables(mem) {
  // The header: the magic number, 1 byte is the least step of a PC, pointers
  // have 8. The moduledata starts with its address and the slice of the names.
  const header = Buffer.from([0xf1, 0xff, 0xff, 0xff, 0, 0, 1, 8]);
  for (let h = -1; (h = mem.indexOf(header, h + 1)) >= 0;) {
    const address = Buffer.alloc(8);
    address.writeBigUInt64LE(BigInt(h));
    for (let md = -1; (md = mem.indexOf(address, md + 1)) >= 0;) {
      if (u64(mem, md + 8) !== h + u64(mem, h + 32)) continue;
      const slice = (i) => ({ address: u64(mem, md + 8 + 24 * i), length: u64(mem, md + 16 + 24 * i) });
      const word = (i) => u64(mem, md + 152 + 8 * i);
      const [names, , , pctab, funcs, ftab] = [0, 1, 2, 3, 4, 5].map(slice);
      const t = { names, pctab, funcs, ftab, findfunctab: { start: word(0), end: word(25) }, funcdata: { start: word(24), end: word(0) } };
      const n = ftab.length - 1; // the last entry is the end
      // On Wasm, the PC of a function is its number.
      for (let i = 0; i <= n; i++) if (u32(mem, ftab.address + 8 * i) !== i) throw new Error("the function table of Go has gaps");
      if (!(t.funcdata.start < t.funcdata.end && t.findfunctab.start < t.findfunctab.end)) throw new Error("unexpected tables of Go");
      return t;
    }
  }
  throw new Error("the binary has no tables of Go");
}

// coldTables returns the [start, end) of everything in the tables that only
// functions with cold(i) use, and tables: the address of a word that is 0
// without them (_runtime/cold_js.go looks at the same one of each function).
export function coldTables(mem, cold) {
  const t = goTables(mem), ranges = [];
  const add = (start, end) => ranges.push({ start, end });
  // What the functions share, by its offset: whether a function that is not cold uses it.
  const pctab = new Map(), funcdata = new Map();
  const use = (map, offset, hot) => map.set(offset, hot || (map.get(offset) ?? false));
  const names = new Uint8Array(t.names.length); // 1: a byte of a name that is needed
  const needName = (offset) => { do names[offset] = 1; while (mem[t.names.address + offset++]); };
  const inlined = new Set(); // the inline trees of functions that are not cold
  let tables = 0;
  for (let i = 0; i < t.ftab.length - 1; i++) {
    const entry = t.ftab.address + 8 * i, f = t.funcs.address + u32(mem, entry + 4), hot = !cold(i);
    const npcdata = u32(mem, f + 28), nfuncdata = mem[f + 43], data = f + 44 + 4 * npcdata;
    if (hot) needName(u32(mem, f + 4));
    else {
      add(entry + 4, entry + 8);
      add(f, data + 4 * nfuncdata);
      tables ||= entry + 4;
    }
    for (let p = f + 16; p < f + 28; p += 4) use(pctab, u32(mem, p), hot); // pcsp, pcfile, pcln
    for (let p = f + 44; p < data; p += 4) use(pctab, u32(mem, p), hot);
    for (let k = 0; k < nfuncdata; k++) {
      const offset = u32(mem, data + 4 * k);
      if (offset === 0xffffffff) continue;
      use(funcdata, offset, hot);
      if (hot && k === 3) inlined.add(offset); // FUNCDATA_InlTree
    }
  }
  // Each table goes up to the start of the next one.
  const unused = (map, base, end) => {
    const offsets = [...map.keys()].sort((a, b) => a - b);
    offsets.forEach((o, i) => {
      const next = i + 1 < offsets.length ? base + offsets[i + 1] : end;
      if (!map.get(o)) add(base + o, next);
      else if (map === funcdata && inlined.has(o)) {
        for (let p = base + o; p + 16 <= next; p += 16) needName(u32(mem, p + 4)); // inlinedCall.nameOff
      }
    });
  };
  unused(pctab, t.pctab.address, t.pctab.address + t.pctab.length);
  unused(funcdata, t.funcdata.start, t.funcdata.end);
  for (let i = 0, start; i < names.length; i++) {
    if (names[i]) continue;
    for (start = i; i < names.length && !names[i];) i++;
    add(t.names.address + start, t.names.address + i);
  }
  ranges.sort((a, b) => a.start - b.start);
  return { ranges, tables };
}
