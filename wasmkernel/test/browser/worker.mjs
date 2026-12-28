// The worker of the pods of the page (index.html): it has the image layers (OPFS, as tabernetes
// keeps them) and runs the pods one after the other on the wasm kernel.
import { startPod, podConfig, podFiles, tabfsRoot } from "../pod.mjs";
import { warmRoot } from "../../api/machine.mjs";
import { workloads } from "../workloads.mjs";

// the layers of an image: fetched once into OPFS, then read like api/layers.mjs does
async function loadImage(name, read) {
  const base = `/images/${name}/`;
  const manifest = await (await fetch(base + "manifest.json")).json();
  const layers = new Map(), indexes = [], stats = { reads: 0, bytes: 0, ms: 0, fetched: 0 };
  const dir = read === "memory" ? null : await (await navigator.storage.getDirectory()).getDirectoryHandle("layers", { create: true });
  await Promise.all(manifest.layers.map(async (l, i) => {
    const id = l.digest.replace("sha256:", "");
    const entries = await (await fetch(`${base}${id}.tar.index.json`)).json();
    let layer;
    const counted = (f) => (offset, dest) => { const t = performance.now(), n = f(offset, dest), ms = performance.now() - t; stats.reads++; stats.bytes += n; stats.ms += ms; stats.log?.push(Math.round((performance.timeOrigin + t) * 10) / 10, Math.round(ms * 100) / 100); return n; };
    if (read === "memory") {
      const tar = new Uint8Array(await (await fetch(`${base}${id}.tar`)).arrayBuffer());
      layer = { read: async (offset, length) => tar.subarray(offset, offset + length), readInto: counted((offset, dest) => { dest.set(tar.subarray(offset, offset + dest.length)); return dest.length; }) };
    } else {
      const handle = await dir.getFileHandle(id + ".tar", { create: true });
      if ((await handle.getFile()).size === 0) {
        const w = await handle.createSyncAccessHandle();
        const body = (await fetch(`${base}${id}.tar`)).body.getReader();
        let at = 0;
        for (;;) { const { done, value } = await body.read(); if (done) break; w.write(value, { at }); at += value.length; }
        w.close();
        stats.fetched += at;
      }
      const file = await handle.getFile();
      layer = { read: async (offset, length) => { stats.reads++; stats.bytes += length; return new Uint8Array(await file.slice(offset, offset + length).arrayBuffer()); } };
      if (read === "opfs") {
        const h = await handle.createSyncAccessHandle({ mode: "read-only" });
        layer.readInto = counted((offset, dest) => h.read(dest, { at: offset }));
      }
    }
    layers.set(id, layer);
    indexes[i] = [id, entries];
  }));
  return { layers, indexes, stats };
}

onmessage = async ({ data: d }) => {
  try {
    // charts.mjs finds the thread of the pod by it
    if (d.heat) performance.mark("wasmkernel-pod");
    const [imageName, wl] = workloads[d.wl];
    const t = performance.now();
    const image = await loadImage(imageName, d.read);
    postMessage({ progress: `image ${imageName}: ${image.indexes.length} layers ready in ${(performance.now() - t).toFixed(0)} ms (${(image.stats.fetched / 1048576).toFixed(0)} MiB fetched)` });
    const conf = podConfig(wl), init = new Uint8Array(d.init);
    const extra = { ...podFiles(conf) };
    for (const [p, name] of Object.entries(wl.files ?? {})) extra[p] = new Uint8Array(await (await fetch(`/bin/${name}`)).arrayBuffer());
    const kernel = { cpu: d.cpu, vmlinux: d.vmlinux, jitConfig: d.jitConfig };
    if (d.smp) kernel.smp = { ...d.smp, worker: () => new Worker(new URL("cpuworker.mjs", import.meta.url), { type: "module" }) };
    // each pod has a way of its own to the thread that compiles
    const make = () => startPod({ kernel: { ...kernel, compiler: d.ways.pop() }, init, tabfs: tabfsRoot(image, extra), memory: d.memory });
    // &heat=1: what the CPU does over time (../heat.mjs), of the last pod
    const heat = d.heat ? (await import("../heat.mjs")).install() : null;
    let prewarm;
    if (d.prewarm) {
      const t = performance.now();
      // as exercise of ../../api/machine.mjs: the root that the pod of "warm" starts in
      const pod = await startPod({ kernel: { ...kernel, compiler: d.ways.pop() }, init, tabfs: { mounts: [warmRoot(init)] }, memory: d.memory });
      pod.line.send("warm");
      await pod.wait("warmed", (l) => l === "warmed");
      prewarm = performance.now() - t;
      postMessage({ progress: `prewarm: ${prewarm.toFixed(0)} ms` });
      await new Promise((r) => setTimeout(r, 300));
    }
    const rounds = [];
    for (let i = 0; i < d.rounds; i++) {
      image.stats.reads = image.stats.bytes = image.stats.ms = 0;
      // with &heat=1: when every read of a layer began and how long it took
      if (heat) image.stats.log = [];
      const t0 = performance.now();
      const pod = await make();
      await pod.go();
      const r = { ready: pod.times.ready, started: pod.times.started };
      if (wl.http) await pod.http(wl.http);
      else if (wl.until) {
        const until = new RegExp(wl.until);
        while (!until.test(pod.console())) {
          if (pod.control.some((l) => l.startsWith("exit ") || l.startsWith("halt ")) || performance.now() - t0 > 900000) throw new Error(`${d.wl} failed: ${pod.control.at(-1)}\n${pod.console().slice(-2000)}`);
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      }
      else {
        const exit = await pod.wait("exit", (l) => l.startsWith("exit 0 ") || l.startsWith("halt "), 600000);
        if (exit !== "exit 0 0" || !pod.console().includes("done")) throw new Error(`${d.wl} failed: ${exit}\n${pod.console().slice(-2000)}`);
      }
      r.done = performance.now() - pod.times.go;
      // on the clock of the computer, for a recorder outside of the page
      r.at = { boot: performance.timeOrigin + t0, go: performance.timeOrigin + pod.times.go, done: performance.timeOrigin + performance.now() };
      if (heat) { r.heat = heat.finish(); r.heat.reads = image.stats.log; }
      if (!wl.http) r.console = pod.console();
      r.stores = pod.stats.tabfs.stores; r.loads = pod.stats.tabfs.loads;
      r.total = performance.now() - t0;
      r.tab = pod.stats.tabfs.reads; r.tabms = pod.stats.tabfs.ms; r.tablater = pod.stats.tabfs.later;
      r.reads = image.stats.reads; r.readMB = image.stats.bytes / 1048576; r.readms = image.stats.ms;
      r.switches = pod.vm.stats.switches; r.idles = pod.vm.stats.idles; r.yields = pod.vm.stats.yields; r.modules = pod.vm.stats.modules; r.moduleBytes = pod.vm.stats.moduleBytes;
      rounds.push(r);
      const f = (v) => v.toFixed(0);
      postMessage({ progress: `${d.wl} round ${d.first ?? i}: ready ${f(r.ready)} ms, started ${f(r.started)} ms, done ${f(r.done)} ms, total ${f(r.total)} ms, tabfs ${r.tab} reads ${r.tabms.toFixed(1)} ms (${r.tablater ?? 0} later), layer reads ${r.reads} ${r.readMB.toFixed(1)} MiB ${r.readms.toFixed(1)} ms, ${r.switches} switches, ${r.idles} idles, ${r.yields} yields` });
    }
    postMessage({ rounds, prewarm });
  } catch (e) { postMessage({ error: String(e?.stack ?? e) }); }
};
