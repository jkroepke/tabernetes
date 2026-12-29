// Service worker behind the "proxy" command of the Tabernetes terminal.
//
// A tab on /tabernetes-proxy/<terminal>/<target>/... shows an address inside
// the WebAssembly of the terminal tab: localhost:<port>, typically kubectl
// port-forward (the target is the port), or <host>:<port> of the cluster, with
// "https:" in front of it for TLS. A web page cannot open a TCP port, so this
// worker hands each request to the terminal tab, which runs it against its
// in-process network and posts the response back. Each page gets a script
// (inPage) for what a service worker does not see: its WebSockets, and links to
// addresses outside of the scope.
//
// /tabernetes-proxy/isolated is no address of the cluster but a frame of the terminal
// tab whose workers may share memory (ctab/isolated.ts).
const scope = new URL(self.registration.scope).pathname; // "/tabernetes-proxy/"
// A model in a tab may need minutes for an answer on the chat page of llm.
// The terminal tab gives up a little earlier (k8s/tabernetes/proxy.go).
const TIMEOUT = 300_000;

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

// The URL names the terminal's browser client ID. Different terminals may
// use the same port, and the route survives a restart of this worker.
const terminals = new Set(); // client ids of the terminal tabs
self.addEventListener("message", (e) => {
  const id = e.source?.id;
  if (!id) return;
  if (e.data?.type === "tabernetes-host") {
    terminals.add(id);
    e.ports[0]?.postMessage({ id });
  } else if (e.data?.type === "tabernetes-bye") {
    // The tab goes away. The worker goes with the last one.
    terminals.delete(id);
    if (!terminals.size) self.registration.unregister();
  } else if (e.data?.type === "tabernetes-socket") {
    e.waitUntil(connect(e.source, e.data, e.ports[0]));
  }
});

// connect hands the MessagePort of a WebSocket (inPage) to the terminal tab.
async function connect(page, { url, protocols }, port) {
  const u = new URL(url);
  let route = routeOf(new URL(page.url).pathname);
  let path = u.pathname;
  if (u.host === self.location.host) {
    const own = routeOf(u.pathname);
    if (own) { route = own; path = own.rest || "/"; }
  } else if (route) {
    const tls = u.protocol === "wss:";
    const local = u.hostname === "localhost" || u.hostname === "127.0.0.1";
    route.target = `${tls ? "https:" : ""}${local ? "" : `${u.hostname}:`}${u.port || (tls ? 443 : 80)}`;
  }
  const tab = route && await self.clients.get(route.host);
  if (!tab) return port.postMessage({ close: true, code: 1006, reason: "", error: "the Tabernetes terminal tab is closed" });
  tab.postMessage({ type: "tabernetes-socket", target: route.target, path: path + u.search, protocols, headers: [["User-Agent", self.navigator.userAgent]] }, [port]);
}

// A "~" before the terminal: the pages run no scripts (open of the npm package,
// web/src/open.ts). The iframe has a sandbox, but a link that a visitor opens in a
// new tab leaves it, so the answers say it too.
const NO_SCRIPTS = "sandbox allow-same-origin allow-forms allow-popups allow-downloads";

// routeOf returns the terminal, the target (with its parts) and the remaining
// path below the scope.
const routeOf = (pathname) => {
  const m = pathname.startsWith(scope) && pathname.slice(scope.length).match(/^(~?)([^/~][^/]*)\/((https:)?(?:([a-z\d.-]+):)?(\d{1,5}))(?=\/|$)/);
  if (!m || Number(m[6]) < 1 || Number(m[6]) > 65535) return null;
  try {
    return { mark: m[1], host: decodeURIComponent(m[2]), target: m[3], origin: `${m[4] ?? "http:"}//${m[5] ?? "localhost"}:${m[6]}`, port: Number(m[6]), rest: pathname.slice(scope.length + m[0].length) };
  } catch { return null; }
};

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname === `${scope}isolated`) {
    e.respondWith(new Response(`<!doctype html><title>Tabernetes</title><script>(${inIsolated})()</script>`, {
      headers: { "content-type": "text/html", "document-isolation-policy": "isolate-and-credentialless" },
    }));
    return;
  }
  const route = routeOf(url.pathname);
  if (route) {
    // Relative links need the trailing slash.
    if (!route.rest) return e.respondWith(Response.redirect(new URL(`${url.pathname}/${url.search}`, url).href, 302));
    return e.respondWith(forward(e.request, route, route.rest + url.search));
  }
  // An absolute path ("/style.css") on a proxied page belongs to its target.
  if (e.clientId) {
    e.respondWith((async () => {
      const client = await self.clients.get(e.clientId);
      const route = client && routeOf(new URL(client.url).pathname);
      return route ? forward(e.request, route, url.pathname + url.search) : fetch(e.request);
    })());
  }
});

// asked returns the headers of a request as the application expects them from its
// own pages: many refuse a login or a form when Origin or Referer have another
// host. A request of another site keeps its Origin.
function asked(req, origin) {
  const headers = new Headers(req.headers);
  const page = URL.parse(req.referrer);
  const own = page?.origin === self.location.origin;
  if (own) {
    // inPage may have changed the address of the page to one of the application
    const from = routeOf(page.pathname) ?? { origin, rest: page.pathname };
    const to = new URL(from.origin).origin; // without :80 and :443, as from a browser
    headers.set("referer", `${to}${from.rest || "/"}${page.search}`);
    if (headers.has("origin") || !["GET", "HEAD"].includes(req.method)) headers.set("origin", to);
  } else if (headers.get("origin") === self.location.origin) headers.set("origin", new URL(origin).origin);
  return headers;
}

async function forward(req, { mark, host, target, origin, port }, path) {
  const body = req.method === "GET" || req.method === "HEAD" ? null : await req.arrayBuffer();
  const msg = { type: "tabernetes-proxy", stream: true, port, target, method: req.method, path, headers: [...asked(req, origin)], body };
  let r;
  try {
    r = await ask(host, msg);
  } catch (err) {
    return text(502, `proxy ${target}: ${err.message}`);
  }
  if (r.error) return text(502, `proxy ${target}: ${r.error}`);
  const headers = new Headers(r.headers);
  const loc = headers.get("location");
  if (loc) {
    // Redirects to the same host stay in the proxy, also from HTTP to HTTPS.
    const u = new URL(loc, `${origin}${path}`), here = new URL(origin).hostname;
    const local = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
    if (local ? here === "localhost" : u.hostname === here) {
      const tls = u.protocol === "https:";
      const to = `${tls ? "https:" : ""}${local ? "" : `${here}:`}${u.port || (tls ? 443 : 80)}`;
      headers.set("location", `${scope}${mark}${encodeURIComponent(host)}/${to}${u.pathname}${u.search}${u.hash}`);
    }
  }
  // An application that forbids frames (X-Frame-Options) means other sites, not
  // the iframe of the page that runs it (web/src/open.ts).
  if (req.destination === "iframe") {
    headers.delete("x-frame-options");
    const csp = headers.get("content-security-policy");
    if (csp) headers.set("content-security-policy", csp.split(",").map((p) => p.split(";").filter((d) => !/^\s*frame-ancestors\b/i.test(d)).join(";")).join(","));
  }
  if (mark) headers.append("content-security-policy", NO_SCRIPTS);
  let content = r.body;
  if ([101, 204, 205, 304].includes(r.status)) {
    content?.cancel?.();
    content = null;
  } else if (!mark && ["document", "iframe", "frame"].includes(req.destination) && /^text\/html\b/i.test(headers.get("content-type"))) {
    const nonce = crypto.randomUUID();
    const csp = headers.get("content-security-policy");
    if (csp) headers.set("content-security-policy", allow(csp, nonce));
    content = withScript(new Uint8Array(await new Response(content).arrayBuffer()), nonce);
  }
  return new Response(content, { status: r.status, statusText: r.statusText, headers });
}

// withScript puts inPage before the other scripts of the page.
function withScript(page, nonce) {
  const text = new TextDecoder("latin1").decode(page); // one character per byte
  const m = [/<head(\s[^>]*)?>/i, /<html(\s[^>]*)?>/i, /<!doctype[^>]*>/i].map((r) => r.exec(text)).find(Boolean);
  const at = m ? m.index + m[0].length : 0;
  const script = `<script nonce="${nonce}">(${inPage})(${JSON.stringify(scope)}, ${/<script\b/i.test(text)})</script>`;
  return new Blob([page.subarray(0, at), script, page.subarray(at)]);
}

// allow adds the nonce of our script to the policies that forbid it.
function allow(csp, nonce) {
  return csp.split(",").map((policy) => {
    const list = policy.split(";").map((d) => d.trim()).filter(Boolean);
    const i = ["script-src-elem", "script-src", "default-src"].map((n) => list.findIndex((d) => d.toLowerCase().split(/\s/)[0] === n)).find((i) => i >= 0);
    if (i === undefined || (/'unsafe-inline'/i.test(list[i]) && !/'(nonce-|sha\d|strict-dynamic)/i.test(list[i]))) return policy;
    const to = `${list[i].replace(/\s*'none'/i, "")} 'nonce-${nonce}'`;
    if (/^default-src/i.test(to)) list.push(to.replace(/^default-src/i, "script-src"));
    else list[i] = to;
    return list.join("; ");
  }).join(",");
}

// inIsolated runs in the isolated frame of a terminal tab (ctab/isolated.ts), beside the pages: it starts
// the workers of machines there. A compiled kernel stays for the next one; the tab cannot give
// one to the frame. The frame has a lock as long as it lives.
function inIsolated() {
  const workers = new Map(), kernels = new Map(); // by their number, by their URL
  const { port1: tab, port2 } = new MessageChannel();
  tab.onmessage = ({ data: { id, url, kernelURL, port } }) => {
    if (!url) {
      workers.get(id)?.terminate();
      workers.delete(id);
      return;
    }
    const worker = new Worker(url);
    workers.set(id, worker);
    worker.onerror = ({ message, filename, lineno, colno }) => tab.postMessage({ id, error: { message, filename, lineno, colno } });
    // the frame of the browser extension is in the page (ctab/extension.ts)
    worker.onmessage = ({ data: m }) => { if (m.type === "extension") tab.postMessage({ extension: m }, [m.port]); };
    worker.postMessage({ type: "port", port, alone: true }, [port]);
    if (!kernels.has(kernelURL)) kernels.set(kernelURL, WebAssembly.compileStreaming(fetch(kernelURL)));
    kernels.get(kernelURL).then((module) => worker.postMessage({ type: "kernel", module }), (e) => {
      kernels.delete(kernelURL);
      worker.postMessage({ type: "kernel", error: `${kernelURL}: ${e.message}` });
    });
  };
  const lock = `tabernetes-isolated-${crypto.randomUUID()}`;
  void navigator.locks.request(lock, () => {
    parent.postMessage({ type: "tabernetes-isolated", isolated: crossOriginIsolated, lock }, location.origin, [port2]);
    return new Promise(() => {});
  });
}

// inPage runs in the pages.
function inPage(scope, scripts) {
  const [below, , host = "localhost"] = location.pathname.slice(scope.length).match(/^[^/]+\/(https:)?(?:([^/:]+):)?\d+/);
  const prefix = scope + below;

  // ---- addresses ----
  // The page is below a path of this site, but its links may start with "/" or
  // have the host of the application. ours returns the address in the scope for
  // such a one, and null for all others.
  const ours = (href) => {
    const u = URL.parse(href);
    if (!u || !/^https?:$/.test(u.protocol)) return null;
    const path = u.pathname + u.search + u.hash;
    if (u.origin === location.origin) return u.pathname.startsWith(scope) ? null : prefix + path;
    if (u.hostname !== host) return null;
    const tls = u.protocol === "https:";
    return `${prefix.slice(0, prefix.lastIndexOf("/") + 1)}${tls ? "https:" : ""}${host === "localhost" ? "" : `${host}:`}${u.port || (tls ? 443 : 80)}${path}`;
  };
  const click = (e) => {
    const a = !e.defaultPrevented && e.composedPath().find((n) => /^(a|area)$/i.test(n.localName) && n.href);
    const url = a && ours(a.href);
    if (url) a.href = url;
  };
  addEventListener("click", click);
  addEventListener("auxclick", click);
  addEventListener("submit", (e) => {
    if (e.defaultPrevented) return;
    const [el, name] = e.submitter?.hasAttribute("formaction") ? [e.submitter, "formaction"] : [e.target, "action"];
    const url = ours(new URL(el.getAttribute(name) ?? "", el.baseURI));
    if (url) el.setAttribute(name, url);
  });

  // What starts at an address of its own does not ask the service worker of the
  // page: workers, new windows and frames.
  const moved = ([url, ...rest]) => [ours(URL.parse(url, document.baseURI)?.href) ?? url, ...rest];
  for (const name of ["Worker", "SharedWorker"]) {
    if (window[name]) window[name] = new Proxy(window[name], { construct: (C, args, target) => Reflect.construct(C, moved(args), target) });
  }
  window.open = new Proxy(window.open, { apply: (fn, win, args) => Reflect.apply(fn, win, moved(args)) });
  new MutationObserver((records) => {
    for (const { target, addedNodes } of records) {
      for (const n of addedNodes.length ? addedNodes : [target]) {
        for (const f of n.localName === "iframe" ? [n] : n.querySelectorAll?.("iframe") ?? []) {
          const url = f.hasAttribute("src") && ours(f.src);
          if (url) f.src = url;
        }
      }
    }
  }).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ["src"] });

  // An application that takes its state from the address (a router in
  // JavaScript) does not know our path, so it starts with its own address, and
  // the browser shows that one. Once it changes the address itself, it stays so. A
  // page that does not gets ours back, for a reload with the button of the
  // browser. In a frame, showPage (web/src/proxyhost.ts) needs ours.
  if (self === window.top) {
    let router = false, busy = false;
    const show = (url) => {
      busy = true;
      try { history.replaceState(history.state, "", url); } finally { busy = false; }
    };
    const back = () => {
      const url = !router && ours(location.href);
      if (url) show(url);
    };
    navigation.addEventListener("navigate", (e) => {
      if (busy || e.hashChange) return;
      if (e.destination.sameDocument) {
        if (e.navigationType !== "traverse") router = true;
        return;
      }
      const url = ours(e.destination.url);
      if (url && e.cancelable && !e.formData && e.downloadRequest == null) {
        e.preventDefault();
        setTimeout(() => location[e.navigationType === "push" ? "assign" : "replace"](url));
      }
      back();
    });
    addEventListener("keydown", (e) => {
      const url = !e.defaultPrevented && (e.key === "F5" || ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "r")) && ours(location.href);
      if (!url) return;
      e.preventDefault();
      location.replace(url);
    });
    if (scripts) {
      show(location.origin + location.pathname.slice(prefix.length) + location.search + location.hash);
      addEventListener("load", () => setTimeout(back, 2000)); // some start after a while
    }
  }

  // ---- WebSockets ----
  // Those to the application go through a MessagePort to the cluster
  // (k8s/tabernetes/proxyport.go). All others stay what they are.
  const Native = window.WebSocket;
  const sw = navigator.serviceWorker;
  if (!sw?.controller) return;
  const open = new Set();
  // Only Chrome tells the other side when the page is gone.
  addEventListener("pagehide", () => { for (const port of open) port.postMessage(null); });
  class WebSocket extends EventTarget {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    CONNECTING = 0;
    OPEN = 1;
    CLOSING = 2;
    CLOSED = 3;
    binaryType = "blob";
    bufferedAmount = 0;
    extensions = "";
    protocol = "";
    readyState = 0;
    #port;
    #sent = Promise.resolve(); // a Blob takes a moment, and the order counts
    #on = {};

    constructor(url, protocols = []) {
      const u = new URL(url, document.baseURI);
      super();
      u.protocol = u.protocol.replace("http", "ws");
      this.url = u.href;
      const { port1, port2 } = new MessageChannel();
      this.#port = port1;
      open.add(port1);
      port1.onmessage = ({ data }) => this.#message(data);
      sw.controller.postMessage({ type: "tabernetes-socket", url: u.href, protocols: [protocols].flat().map(String) }, [port2]);
    }

    #message(m) {
      if (m.open) {
        if (this.readyState) return;
        this.readyState = 1;
        this.protocol = m.protocol;
        this.dispatchEvent(new Event("open"));
      } else if (m.close) {
        this.readyState = 3;
        open.delete(this.#port);
        this.#port.close();
        if (m.error) { // not when an open connection breaks off, as in Chrome
          console.warn(`WebSocket ${this.url}: ${m.error}`);
          this.dispatchEvent(new Event("error"));
        }
        this.dispatchEvent(new CloseEvent("close", { code: m.code, reason: m.reason, wasClean: m.code !== 1006 }));
      } else if (this.readyState === 1) {
        const data = typeof m === "string" ? m : this.binaryType === "blob" ? new Blob([m]) : m.buffer;
        this.dispatchEvent(new MessageEvent("message", { data, origin: new URL(this.url).origin }));
      }
    }

    send(data) {
      if (!this.readyState) throw new DOMException("Still in CONNECTING state.", "InvalidStateError");
      if (this.readyState > 1) return;
      // a copy: the page may change its buffer after the call
      const copy = data instanceof Blob ? data.arrayBuffer()
        : data instanceof ArrayBuffer ? data.slice()
          : ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice() : String(data);
      this.#sent = this.#sent.then(async () => this.#port.postMessage(await copy));
    }

    close(code, reason = "") {
      if (code !== undefined && code !== 1000 && !(code >= 3000 && code <= 4999)) throw new DOMException(`The close code must be 1000 or from 3000 to 4999, ${code} is neither.`, "InvalidAccessError");
      if (this.readyState > 1) return;
      const early = !this.readyState;
      this.readyState = 2;
      if (!early) this.#sent = this.#sent.then(() => this.#port.postMessage({ close: true, code, reason: String(reason) }));
      else setTimeout(() => { this.#port.postMessage(null); this.#message({ close: true, code: 1006, reason: "", error: "closed before the connection was there" }); });
    }

    #handler(type, fn) {
      this.removeEventListener(type, this.#on[type]);
      this.#on[type] = typeof fn === "function" ? fn : null;
      this.addEventListener(type, this.#on[type]);
    }

    get onopen() { return this.#on.open ?? null; }
    set onopen(fn) { this.#handler("open", fn); }
    get onmessage() { return this.#on.message ?? null; }
    set onmessage(fn) { this.#handler("message", fn); }
    get onerror() { return this.#on.error ?? null; }
    set onerror(fn) { this.#handler("error", fn); }
    get onclose() { return this.#on.close ?? null; }
    set onclose(fn) { this.#handler("close", fn); }
  }
  window.WebSocket = new Proxy(WebSocket, {
    construct(C, args, target) {
      const u = URL.parse(args[0], document.baseURI);
      const mine = u && /^(http|ws)s?:$/.test(u.protocol) && (u.host === location.host || u.hostname === host);
      return mine ? Reflect.construct(C, args, target) : Reflect.construct(Native, args);
    },
  });
}

async function ask(host, msg) {
  const tab = await self.clients.get(host);
  if (!tab || new URL(tab.url).pathname.startsWith(scope)) throw new Error("the Tabernetes terminal tab is closed");
  terminals.add(host);
  return new Promise((resolve, reject) => {
    const { port1, port2 } = new MessageChannel();
    const timer = setTimeout(() => {
      port1.close();
      reject(new Error("no answer from the Tabernetes terminal tab (is the cluster running?)"));
    }, TIMEOUT);
    port1.onmessage = ({ data }) => {
      clearTimeout(timer);
      if (data.stream) data.body = streamOf(port1);
      else port1.close(); // an error
      resolve(data);
    };
    tab.postMessage(msg, [port2]);
  });
}

// streamOf is the body of a response: chunks, and null or {error} at the end.
function streamOf(port) {
  const chunks = [];
  let wake = () => {};
  port.onmessage = ({ data }) => { chunks.push(data); wake(); };
  return new ReadableStream({
    async pull(control) {
      while (!chunks.length) await new Promise((resolve) => { wake = resolve; });
      const chunk = chunks.shift();
      if (chunk instanceof Uint8Array) {
        control.enqueue(chunk);
        port.postMessage("more"); // Go sends only so many ahead
        return;
      }
      port.close();
      if (chunk) control.error(new Error(chunk.error));
      else control.close();
    },
    cancel() {
      port.postMessage(null);
      port.close();
    },
  }, { highWaterMark: 0 });
}

function text(status, s) {
  return new Response(s + "\n", { status, headers: { "content-type": "text/plain; charset=utf-8" } });
}
