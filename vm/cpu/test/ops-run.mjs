// SPDX-License-Identifier: MIT
// Runs the loops of ops.S or loops.c in Node.js and in a worker of a browser, for ops.mjs.
import { loadCPU, Kernel, runProgram } from "./a64user.mjs";

/** ns of each of the loops `ops`, for one of the `per` parts of a round */
export async function measure(wasm, elf, ops, { rounds: ROUNDS, per }) {
  const out = [];
  for (const op of ops) {
    const cpu = await loadCPU(wasm, 64 << 20), k = new Kernel(cpu);
    const run = (rounds) => {
      const t = performance.now(), r = runProgram(k, elf, ["ops", String(op), String(rounds)], {});
      if (r.r !== "exit") throw new Error(`loop ${op}: ${r.killed ?? r.r}`);
      return performance.now() - t;
    };
    // the first runs compile the page, and the engine optimises it on another thread
    run(ROUNDS);
    await new Promise((ok) => setTimeout(ok, 30));
    // then as many rounds as fit into ~50 ms
    const long = Math.ceil(ROUNDS * Math.min(32, Math.max(1, 50 / run(ROUNDS)))), short = long >> 3;
    run(long);
    out.push((run(long) - run(short)) * 1e6 / ((long - short) * per));
  }
  return out;
}

if (globalThis.WorkerGlobalScope && self instanceof WorkerGlobalScope) onmessage = async ({ data: { url, bin, ops, size } }) => {
  try {
    const get = async (u) => new Uint8Array(await (await fetch(u)).arrayBuffer());
    const [wasm, elf] = await Promise.all([get(url), get(`/cpu/test/bin/${bin}`)]);
    postMessage(await measure(wasm, elf, ops, size));
  } catch (e) { postMessage({ error: String(e.stack ?? e) }); }
};
