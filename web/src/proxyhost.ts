// What proxy, open (open.ts) and the page on the origin of the frames (frame.ts)
// share: the service worker (web/proxy-sw.js), and the pages that it shows in a
// frame.
import type { ProxyResponse } from "./types.ts";

export interface Target { target: string; path: string }
export type ProxyHost = NonNullable<ReturnType<typeof proxyHost>>;

// Of the service worker, one by one from the page.
interface ProxyRequest {
  type: string;
  stream?: boolean;
  /** of an older worker */
  port?: number;
  target?: string | number;
  method: string;
  path: string;
  headers: [string, string][];
  body?: ArrayBuffer | null;
}

// parse reads the argument of proxy: a port of localhost, or a URL, with or
// without the scheme. The target is what the tab has in its path and Go gets
// (k8s/tabernetes/proxy.go): "8080", "10.0.2.1:80", "https:web.example.com:443".
export function parse(arg: string): Target | null {
  const valid = (port: number) => port >= 1 && port <= 65535;
  if (/^\d+$/.test(arg)) return valid(Number(arg)) ? { target: `${Number(arg)}`, path: "" } : null;
  const scheme = /^https?:\/\//.test(arg);
  if (!scheme && arg.includes("://")) return null;
  let u;
  try { u = new URL(scheme ? arg : `http://${arg}`); } catch { return null; }
  if (!/^[a-z\d.-]+$/.test(u.hostname)) return null; // IPv6
  const tls = u.protocol === "https:" || (!scheme && u.port === "443");
  const port = Number(u.port || (tls ? 443 : 80));
  if (!valid(port)) return null;
  const local = u.hostname === "localhost" || u.hostname === "127.0.0.1";
  return { target: `${tls ? "https:" : ""}${local ? "" : `${u.hostname}:`}${port}`, path: u.pathname.slice(1) + u.search + u.hash };
}

// addressOf is the way back: the URL of a target in the cluster.
export function addressOf(target: string, path = "") {
  const [, tls, host = "localhost", port] = target.match(/^(https:)?(?:(.+):)?(\d+)$/)!;
  return new URL(`${tls ?? "http:"}//${host}:${port}/${path}`).href;
}

// answer runs a request of the service worker against the cluster, or connects
// a WebSocket of a page. The answer comes on the port.
export async function answer(request: ProxyRequest, reply: MessagePort): Promise<unknown> {
  if (request.stream || request.type === "tabernetes-socket") return globalThis.tabernetes.serve(request, reply);
  // a worker of an older release takes one message, and knows only ports
  const { port, target = port!, method, path, headers, body } = request;
  try {
    const r: ProxyResponse = await globalThis.tabernetes.proxy(target, method, path, headers, body ? new Uint8Array(body) : null);
    reply.postMessage(r, [r.body.buffer]);
  } catch (err) {
    reply.postMessage({ error: (err as Error).message });
  }
}

const REQUESTS = ["tabernetes-proxy", "tabernetes-socket"];
export const isRequest = (message: any): message is ProxyRequest => REQUESTS.includes(message?.type);

// proxyHost registers the service worker, which hands the requests of the
// pages below scope to onRequest. It returns null where the browser has none. signal ends it.
export function proxyHost({ worker = "/tabernetes-proxy/sw.js", scope = "/tabernetes-proxy/", onRequest = answer, signal }: { worker?: string; scope?: string; onRequest?: (request: ProxyRequest, reply: MessagePort) => unknown; signal?: AbortSignal } = {}) {
  const sw = navigator.serviceWorker;
  if (!sw) return null;
  sw.addEventListener("message", (e) => {
    if (isRequest(e.data)) void onRequest(e.data, e.ports[0]);
  }, { signal });
  sw.startMessages();

  // The worker only serves the terminal tabs of this page. Every tab that
  // used it says goodbye, and the worker unregisters when the last one is
  // gone. Tabs it still controls keep it until they close.
  let last: ServiceWorker | null = null;
  let id: string | null = null;
  const bye = () => {
    last?.postMessage({ type: "tabernetes-bye" });
    last = null;
  };
  addEventListener("pagehide", bye, { signal });
  signal?.addEventListener("abort", bye);
  // Register each time: the worker may have unregistered in the meantime.
  async function activeWorker(): Promise<ServiceWorker> {
    const reg = await sw.register(worker, { scope });
    if (!reg.active) {
      const w = (reg.installing || reg.waiting)!;
      await new Promise<void>((resolve) => w.addEventListener("statechange", () => w.state === "activated" && resolve()));
    }
    return (last = reg.active!);
  }
  return {
    scope,
    // The browser's client ID stays valid when the service worker restarts.
    async hello() {
      const worker = await activeWorker();
      id = await new Promise<string>((resolve, reject) => {
        const { port1, port2 } = new MessageChannel();
        const timer = setTimeout(() => {
          port1.close();
          reject(new Error("the proxy worker does not answer"));
        }, 10000);
        port1.onmessage = ({ data }) => {
          clearTimeout(timer);
          port1.close();
          resolve(data.id);
        };
        worker.postMessage({ type: "tabernetes-host" }, [port2]);
      });
    },
    // scripts: false: the worker allows the page none
    urlOf: (target: string, path = "", scripts = true) => new URL(`${scope}${scripts ? "" : "~"}${encodeURIComponent(id!)}/${target}/${path}`, location.href).href,
  };
}

// showPage shows a target in a frame of this origin and keeps the frame in the
// cluster. The pages live below a path, so a link to "/about" or to the host of
// the page itself would leave it: such a link goes to the target instead.
// onNavigate gets the address in the cluster of every page. Resolves once the
// first page is there.
export async function showPage(iframe: HTMLIFrameElement, host: ProxyHost, to: Target, { onNavigate, signal, scripts }: { onNavigate?: (address: string) => void; signal?: AbortSignal; scripts: boolean }) {
  await host.hello();
  signal?.throwIfAborted();
  let { target } = to;
  const urlOf = (target: string, path: string) => host.urlOf(target, path, scripts);
  const routeOf = ({ origin, pathname, search, hash }: URL | Location): Target | null => {
    const m = origin === location.origin && pathname.startsWith(host.scope) && pathname.slice(host.scope.length).match(/^[^/]+\/([^/]+)\/(.*)$/);
    return m ? { target: m[1], path: m[2] + search + hash } : null;
  };
  // the URL below the scope for one that leaves it, null for all others
  const back = (href: string) => {
    let u;
    try { u = new URL(href); } catch { return null; }
    if (!/^https?:$/.test(u.protocol) || routeOf(u)) return null;
    if (u.origin === location.origin) return urlOf(target, u.pathname.slice(1) + u.search + u.hash);
    if (u.hostname !== new URL(addressOf(target)).hostname) return null;
    const other = parse(u.href);
    return other && urlOf(other.target, other.path);
  };
  const click = (e: Event) => {
    const a = !e.defaultPrevented && (e.composedPath() as HTMLAnchorElement[]).find((n) => /^(a|area)$/i.test(n.localName) && n.href);
    const url = a && back(a.href);
    if (url) a.href = url;
  };
  const submit = (e: SubmitEvent) => {
    if (e.defaultPrevented) return;
    const [el, name] = e.submitter?.hasAttribute("formaction") ? [e.submitter, "formaction"] : [e.target as HTMLElement, "action"];
    const url = el.hasAttribute(name) && back(new URL(el.getAttribute(name)!, el.baseURI).href);
    if (url) el.setAttribute(name, url);
  };
  await new Promise<void>((resolve, reject) => {
    signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
    iframe.addEventListener("load", () => {
      const win = iframe.contentWindow!;
      let href;
      try { href = win.location.href; } catch { return resolve(); } // a page of another origin
      if (href === "about:blank") return;
      // a script or a redirect left the scope
      const url = back(href);
      if (url) return win.location.replace(url);
      let shown: string | undefined;
      const report = () => {
        const route = routeOf(win.location);
        if (!route) return;
        target = route.target;
        const address = addressOf(target, route.path);
        if (address !== shown) onNavigate?.(shown = address);
      };
      report();
      win.addEventListener("click", click);
      win.addEventListener("auxclick", click);
      win.addEventListener("submit", submit);
      win.navigation?.addEventListener("currententrychange", report); // pushState
      resolve();
    }, { signal });
    iframe.src = urlOf(target, to.path);
  });
}
