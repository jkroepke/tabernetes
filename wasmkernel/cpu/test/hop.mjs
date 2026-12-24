// SPDX-License-Identifier: MIT
// what a hop between two "pages" costs: node hop.mjs   (or import in a worker: run(fetchBytes))
const XTLBP = 64, XTLB = 0x10000, META = 0x20000, OPS = 0x30000, SLOT_BASE = 16;
export async function run(read, log) {
  const res = {};
  for (const variant of ["sep", "const", "cell", "cr", "oneInd", "oneDir", "oneFn"]) {
    const memory = new WebAssembly.Memory({ initial: 16 }), table = new WebAssembly.Table({ initial: 64, element: "anyfunc" });
    let a, b;
    const u32 = new Uint32Array(memory.buffer), u64 = new BigUint64Array(memory.buffer), u16 = new Uint16Array(memory.buffer);
    const inst = async (n) => new WebAssembly.Instance(await WebAssembly.compile(await read(n + ".wasm")), { env: { memory, table } }).exports;
    if (["sep", "const", "cell", "cr"].includes(variant)) { a = (await inst(variant + "A")).f; b = (await inst(variant + "B")).f; u32[128 >> 2] = 2; u32[132 >> 2] = 1; }
    else { const x = await inst(variant); a = x.a; b = x.b ?? x.a; }
    table.set(SLOT_BASE, a); table.set(SLOT_BASE + 1, b);
    const R = 0x1000, VA = 0x400000n, HOST = 0x80000;
    u32[XTLBP >> 2] = XTLB;
    for (let p = 0; p < 2; p++) {
      const vp = (VA >> 12n) + BigInt(p), e = XTLB + (Number(vp) & 1023) * 32;
      u64[(e + 16) >> 3] = vp;
      u32[(e + 24) >> 2] = (HOST + p * 4096 - Number(vp) * 4096) >>> 0;
      u32[(e + 28) >> 2] = p + 1;
      u32[(META + p * 16) >> 2] = HOST + p * 4096 + 1;
      u16[(OPS + p * 2048) >> 1] = 7;
    }
    const N = 2e8;
    let best = 1e9;
    for (let w = 0; w < 4; w++) {
      u64[(R + 256) >> 3] = VA; u64[R >> 3] = 0n; u64[(R + 8) >> 3] = 0n;
      const t = performance.now();
      let hops = 0;
      for (let i = 0; i < 100; i++) { const left = a(R, 0, N / 100 * 3) ; hops += N / 100; if (left > 0) throw new Error(variant + " left " + left); }
      const ms = performance.now() - t;
      if (variant === "cr") hops /= 2;
      if (variant !== "cr" && Number(u64[(R + 8) >> 3]) !== hops) throw new Error(variant + " ran " + u64[(R + 8) >> 3] + " of " + hops);
      best = Math.min(best, ms * 1e6 / hops);
    }
    res[variant] = +best.toFixed(2);
    log(variant.padEnd(8) + best.toFixed(2) + " ns per hop");
  }
  return res;
}
if (typeof process !== "undefined" && process.argv[1]?.endsWith("hop.mjs")) {
  const fs = await import("node:fs");
  await run((n) => fs.readFileSync(new URL(n, import.meta.url)), console.log);
}
