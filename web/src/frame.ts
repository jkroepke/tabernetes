// The script of proxy-frame.html, the page behind the option frames of the npm
// package (open.ts). It lives on an origin of its own, shows the pages of the
// cluster in a frame, and hands their requests to the page with the cluster.
import { parse, proxyHost, showPage } from "./proxyhost.ts";

// Whoever embeds this page decides what runs on this origin, so it takes only
// the origins that proxy-frame.html names.
const parents = document.documentElement.dataset.parents?.split(/\s+/).filter(Boolean) ?? [];
const iframe = document.querySelector("iframe")!;
let started = false;

addEventListener("message", async (e) => {
  if (e.source !== parent || e.data?.type !== "tabernetes-open" || started) return;
  if (!parents.includes(e.origin)) {
    parent.postMessage({ type: "tabernetes-frame", error: `data-parents of ${location.href} does not name ${e.origin}` }, e.origin);
    return;
  }
  started = true;
  const [port] = e.ports;
  try {
    const host = proxyHost({
      worker: new URL("proxy-sw.js", location.href).href,
      scope: new URL("proxy/", location.href).pathname,
      onRequest: (request, reply) => port.postMessage(request, [reply]),
    });
    if (!host) throw new Error(`the browser has no service workers on ${location.origin}`);
    await showPage(iframe, host, parse(e.data.address)!, { scripts: true, onNavigate: (address) => port.postMessage({ type: "navigate", address }) });
    port.postMessage({ type: "open" });
  } catch (err) {
    port.postMessage({ type: "error", error: (err as Error).message });
  }
});
if (parent !== window) parent.postMessage({ type: "tabernetes-frame" }, "*");
