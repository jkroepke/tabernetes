// The terminal of the page of the blog: the element #tabernetes with the
// URLs of the files in data-* attributes (layouts/_shortcodes/tabernetes.html
// of jkroepke/blog), and the status line #tabernetes-status under it. The
// npm package has the same with an API (lib.js).
import { invited, start, startNode } from "./lib.js";
import { linked } from "./tour.js";

const el = document.getElementById("tabernetes");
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
// The command lines of a link (#run=, tour.js): of the one that opened the
// page, and of one on the page that is clicked later. The address loses them,
// so a reload does not bring them again.
const commands = () => {
  const c = linked(location.hash);
  if (c.length) history.replaceState(null, "", location.pathname + location.search);
  return c;
};
addEventListener("hashchange", () => {
  const c = commands();
  if (c.length) globalThis.tabernetesTerminal?.offer?.(c);
});
const url = (name) => attrs[name] && new URL(attrs[name], location.href).href;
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
  commands: commands(),
};
// a phone that scanned the QR code of join --phone (phone.js)
if (invited()) startNode(el, options, url);
else start(el, options, url, Number(d.size) || 0);
