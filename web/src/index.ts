// tabernetes.js of a release: the API of the npm package (lib.ts), for a page
// that serves the files of a release itself. A page may still have the URLs
// in data-* attributes of the element #tabernetes instead: then the cluster
// starts in it at once. That is the old way (docs/Embedding.md).
import { invited, start, startNode } from "./lib.ts";

export { assetFiles, createCluster, createNode, findExtension, invited, runningCluster, Outgoing } from "./lib.ts";
import type { AssetName, ClusterOptions } from "./public.ts";

const el = document.getElementById("tabernetes");
if (el?.dataset.wasm) {
  const d = el.dataset;
  const attrs: Partial<Record<AssetName, string>> = {
    wasm: d.wasm,
    unzstd: d.worker,
    gpuWorker: d.gpuWorker,
    cluster: d.cluster,
    vmWorker: d.vmWorker,
    vmKernel: d.vmKernel,
    vmCPU: d.vmCpu,
    vmInit: d.vmInit,
    vmNodeKernel: d.vmNodeKernel,
  };
  // a URL (docker.io), or JSON: {"docker.io": URL, "ghcr.io": URL}
  const mirrors = d.registry && (d.registry.trim().startsWith("{") ? JSON.parse(d.registry) : { "docker.io": d.registry });
  const options: ClusterOptions = {
    // without the ones that a template left empty
    outgoing: mirrors ? { images: [Object.fromEntries(Object.entries(mirrors as Record<string, string>).filter(([, m]) => m)), "extension", "node"] } : undefined,
    status: document.getElementById("tabernetes-status") ?? undefined,
    // the service worker of proxy: /tabernetes-proxy/sw.js (proxy.ts)
    proxy: {},
    hostname: d.hostname || "jkroepke.de",
    nodeImage: d.image,
    stun: d.stun,
    relay: d.relay,
    links: true,
    // off by default in createCluster, but these pages always had them
    doom: true,
    llm: true,
  };
  const url = (name: AssetName) => attrs[name] && new URL(attrs[name], location.href).href;
  // a browser that opened the link of join --remote (guest.ts)
  if (invited()) startNode(el, options, url);
  else start(el, options, url, Number(d.size) || 0);
}
