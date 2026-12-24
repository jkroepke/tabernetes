// The terminal of the page of the blog: the element #tabernetes with the
// URLs of the files in data-* attributes (layouts/_shortcodes/tabernetes.html
// of jkroepke/blog), and the status line #tabernetes-status under it. The
// npm package has the same with an API (lib.js).
import { start } from "./lib.js";

const el = document.getElementById("tabernetes");
const d = el.dataset;
const attrs = {
  wasm: d.wasm,
  unzstd: d.worker,
  gpuWorker: d.gpuWorker,
  cluster: d.cluster,
  vmWorker: d.vmWorker,
  vmWasm: d.vmWasm,
  vmKernel: d.vmKernel,
  vmInit: d.vmInit,
  vmJit: d.vmJit,
  vmState: d.vmState,
  podVM: d.podVm,
  podKernel: d.podKernel,
  podCPU: d.podCpu,
  podInit: d.podInit,
};
const url = (name) => attrs[name] && new URL(attrs[name], location.href).href;
start(el, {
  registry: d.registry,
  // "wasm": experimental, see lib.js
  podRuntime: d.podRuntime,
  status: document.getElementById("tabernetes-status") ?? undefined,
  // the service worker of proxy: /tabernetes-proxy/sw.js (proxy.js)
  proxy: {},
  hostname: d.hostname || "jkroepke.de",
  nodeImage: d.image,
  stun: d.stun,
  relay: d.relay,
}, url, Number(d.size) || 0);
