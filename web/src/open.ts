// open(iframe, address) of the npm package: a page of the cluster in an iframe,
// always in a sandbox. The pages come from the service worker of proxy, and a
// service worker serves no frame with an opaque origin (a sandbox without
// allow-same-origin): its scripts, styles and images would go to the network.
// With allow-same-origin, a script of a pod could do all that the page can. So
// there are two ways:
//
//   - on the origin of the page: a sandbox without scripts, and
//     the service worker forbids them too, for a link that is opened in a new tab.
//   - with the option frames: proxy-frame.html (frame.ts) on another origin has a
//     service worker of its own, and scripts run there, away from the page.
import type { OpenOptions } from "./public.ts";
import { addressOf, answer, isRequest, parse, showPage, type ProxyHost } from "./proxyhost.ts";

const SANDBOX = "allow-same-origin allow-forms allow-popups allow-downloads";

// framesURL checks the option frames.
export function framesURL(frames: string | URL | undefined) {
  if (!frames) return null;
  const url = new URL("proxy-frame.html", new URL(String(frames).replace(/\/?$/, "/"), location.href));
  if (url.origin === location.origin) throw new TypeError("createCluster: frames must be on another origin than the page, or a pod could script the page");
  return url;
}

export function opener({ host, frames, signal: end }: { host: ProxyHost | null | undefined; frames: URL | null; signal: AbortSignal }) {
  const opened = new WeakMap<HTMLIFrameElement, AbortController>(); // iframe -> AbortController
  return async function open(iframe: HTMLIFrameElement, address: string | URL, { onNavigate }: OpenOptions = {}): Promise<void> {
    if (!(iframe instanceof HTMLIFrameElement) || !iframe.isConnected) throw new TypeError("open: the first argument must be an iframe in the document");
    const to = parse(String(address));
    if (!to) throw new TypeError(`open: ${address} is not an address of the cluster`);
    if (!frames && !host) throw new Error("open needs the service worker of proxy: the browser has none here, or proxy is false");
    opened.get(iframe)?.abort();
    const control = new AbortController();
    const signal = AbortSignal.any([control.signal, end]);
    opened.set(iframe, control);
    // before the navigation: that is when a sandbox takes effect
    iframe.setAttribute("sandbox", frames ? `${SANDBOX} allow-scripts allow-modals` : SANDBOX);
    iframe.removeAttribute("srcdoc");
    if (!frames) return showPage(iframe, host!, to, { onNavigate, signal, scripts: false });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`open: ${frames.href} does not answer`)), 15000);
      signal.addEventListener("abort", () => { clearTimeout(timer); reject(signal.reason); });
      let current = addressOf(to.target, to.path);
      addEventListener("message", (e) => {
        if (e.source !== iframe.contentWindow || e.origin !== frames.origin || e.data?.type !== "tabernetes-frame") return;
        clearTimeout(timer);
        if (e.data.error) return reject(new Error(`open: ${e.data.error}`));
        // also after a reload of the frame
        const { port1, port2 } = new MessageChannel();
        port1.onmessage = ({ data, ports }) => {
          if (signal.aborted) return port1.close();
          if (isRequest(data)) void answer(data, ports[0]);
          else if (data.type === "navigate") onNavigate?.(current = data.address);
          else if (data.type === "open") resolve();
          else if (data.type === "error") reject(new Error(`open: ${data.error}`));
        };
        e.source!.postMessage({ type: "tabernetes-open", address: current }, frames.origin, [port2]);
      }, { signal });
      iframe.src = frames.href;
    });
  };
}
