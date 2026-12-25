// SPDX-License-Identifier: MIT
// One workload in a dedicated worker of a browser; bench-browser.mjs starts it.
import { loadCPU, Kernel, runProgram } from "./a64user.mjs";
import { data, workloads } from "./workloads.mjs";

onmessage = async ({ data: { name, jit } }) => {
  try {
    const [prog, argv, size] = workloads[name];
    const get = async (url) => new Uint8Array(await (await fetch(url)).arrayBuffer());
    const [wasm, elf] = await Promise.all([get("/dist/a64-cpu.wasm"), get("/test/bin/" + prog)]);
    const cpu = await loadCPU(wasm, 256 << 20, { jit: jit !== "0" });
    const k = new Kernel(cpu);
    k.files.set("/bin/busybox", elf);
    const t0 = performance.now();
    const r = runProgram(k, elf, [prog, ...argv].slice(prog === "busybox" ? 1 : 0), size ? { stdin: data(size) } : {});
    postMessage({ r: r.r === "exit" ? r.status : r.killed || r.r, instructions: r.instructions, ms: performance.now() - t0, modules: cpu.modules, bytes: cpu.moduleBytes, fused: cpu.x.a64_jit_stat(2), out: (r.out || "").slice(0, 60) });
  } catch (e) {
    postMessage({ r: "error " + e.message + " " + e.stack, instructions: 0, ms: 0 });
  }
};
