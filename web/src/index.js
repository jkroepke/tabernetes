// tabernetes.js of a release: the API of the npm package (lib.js), for a page
// that serves the files of a release itself. A page may still have the URLs
// in data-* attributes of the element #tabernetes instead: then the cluster
// starts in it at once. That is the old way (docs/Embedding.md).
import { invited, start, startNode } from "./lib.js";

export { assetFiles, createCluster, createNode, invited, runningCluster } from "./lib.js";

const el = document.getElementById("tabernetes");
if (el?.dataset.wasm) {
  const d = el.dataset;
  const attrs = {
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
  const options = {
    // a URL (docker.io), or JSON: {"docker.io": URL, "ghcr.io": URL}
    registry: d.registry?.trim().startsWith("{") ? JSON.parse(d.registry) : d.registry,
    status: document.getElementById("tabernetes-status") ?? undefined,
    // the service worker of proxy: /tabernetes-proxy/sw.js (proxy.js)
    proxy: {},
    hostname: d.hostname || "jkroepke.de",
    nodeImage: d.image,
    stun: d.stun,
    relay: d.relay,
    links: true,
  };
  const url = (name) => attrs[name] && new URL(attrs[name], location.href).href;
  // a browser that opened the link of join --browser (guest.js)
  if (invited()) startNode(el, options, url);
  else start(el, options, url, Number(d.size) || 0);
}
