// What the control plane and the machines of a tab use: cluster.usage() of the
// npm package, for a meter on the page. Nothing is measured until someone asks,
// except for the time in Go, which is two readings of the clock each time that
// Go runs.

let busy = 0, running = false;

// measure counts the time that the thread spends in go. All of the control plane
// (the kube-apiserver, the controllers, the shells) is in it.
export function measure(go) {
  const resume = go._resume;
  go._resume = function () {
    if (running) { resume.call(this); return; } // JavaScript that Go called calls Go
    const t0 = performance.now();
    running = true;
    try { resume.call(this); } finally {
      running = false;
      busy += performance.now() - t0;
    }
  };
}

/** what the control plane in this thread uses: seconds of CPU time, bytes */
export function controlPlane() {
  const [received, sent] = globalThis.tabernetes?.traffic?.() ?? [0, 0];
  return { cpu: busy / 1000, memory: globalThis.tabernetesMemory?.buffer.byteLength ?? 0, received, sent };
}

// storage is what the browser stores for the origin of the page. It is null where the
// browser does not tell.
export async function storage() {
  const e = await navigator.storage?.estimate?.().catch(() => null);
  if (!e) return null;
  const d = e.usageDetails; // Chromium only
  return { used: e.usage ?? 0, available: e.quota ?? 0, ...(d ? { images: d.fileSystem ?? 0, program: d.caches ?? 0, cluster: d.indexedDB ?? 0 } : {}) };
}

const EXEC_PORT = 60250; // of init (wasmkernel/init/init.c)
const OUT_STDOUT = 1, OUT_EXIT = 3;

// machine tells what all of a machine (its handle, vm.js) uses, or null when its init does
// not answer. The CPU time is the one of its worker (busy in wasmkernel/host/kernel.mjs), which
// answers before the init does.
export async function machine(handle, name) {
  let cpu;
  void handle.cpuTime().then((s) => { cpu = s; });
  const m = await ask(handle, name);
  return m && { ...m, cpu: cpu ?? m.cpu };
}

function ask(handle, name) {
  return new Promise((resolve) => {
    let got = new Uint8Array(0), text = "";
    const done = (v) => { clearTimeout(timer); resolve(v); conn.close(); };
    const timer = setTimeout(() => done(null), 2000);
    const data = (b) => {
      const all = new Uint8Array(got.length + b.length);
      all.set(got); all.set(b, got.length);
      got = all;
      while (got.length >= 5) {
        const size = new DataView(got.buffer, got.byteOffset).getUint32(1);
        if (got.length < 5 + size) return;
        if (got[0] === OUT_EXIT) { done(parse(name, text)); return; }
        if (got[0] !== OUT_STDOUT) { done(null); return; } // an init that does not know it
        text += new TextDecoder().decode(got.subarray(5, 5 + size));
        got = got.subarray(5 + size);
      }
    };
    const conn = handle.connect(EXEC_PORT, () => conn.write(new TextEncoder().encode('{"usage":true}\n')), data, () => {}, () => done(null));
  });
}

// parse reads the answer of init: "cpu <ms>", "mem <KiB>" and "net <bytes in> ... <bytes out> ...".
export function parse(name, text) {
  const f = Object.fromEntries(text.trim().split("\n").map((l) => l.split(" ")).map(([k, ...v]) => [k, v.map(Number)]));
  if (!f.cpu || !f.mem) return null;
  return { name, cpu: f.cpu[0] / 1000, memory: f.mem[0] * 1024, received: f.net?.[0] ?? 0, sent: f.net?.[4] ?? 0 };
}
