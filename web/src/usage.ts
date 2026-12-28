// What the control plane of a tab uses: cluster.usage() of the npm package, for a
// meter on the page (the machines: ctab/usage.ts). Nothing is measured until someone asks,
// except for the time in Go, which is two readings of the clock each time that
// Go runs.

let busy = 0, running = false;

// measure counts the time that the thread spends in go. All of the control plane
// (the kube-apiserver, the controllers, the shells) is in it.
export function measure(go: { _resume(): void }) {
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
