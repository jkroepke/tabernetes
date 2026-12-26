// proxy <port> opens what listens on localhost:<port> of the in-browser
// cluster (kubectl port-forward) in a new tab, proxy <url> an address of the
// cluster: a load balancer, a NodePort, the host of an Ingress or HTTPRoute. A
// service worker (web/proxy-sw.js, served as /tabernetes-proxy/sw.js) catches the
// requests of that tab and posts them here; Go runs them against its in-process
// network.
const B = (s) => `\x1b[1m${s}\x1b[0m`;
const DIM = (s) => `\x1b[2m${s}\x1b[0m`;

// parse reads the argument of proxy: a port of localhost, or a URL, with or
// without the scheme. The target is what the tab has in its path and Go gets
// (k8s/tabernetes/proxy.go): "8080", "10.0.2.1:80", "https:web.example.com:443".
export function parse(arg) {
  const valid = (port) => port >= 1 && port <= 65535;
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

export function proxyBuiltins({ worker = "/tabernetes-proxy/sw.js", scope = "/tabernetes-proxy/", status } = {}) {
  const sw = navigator.serviceWorker;
  if (sw) {
    sw.addEventListener("message", async (e) => {
      if (e.data?.type !== "tabernetes-proxy") return;
      const [reply] = e.ports;
      // a worker of an older release knows only ports
      const { port, target = port, method, path, headers, body } = e.data;
      try {
        const r = await globalThis.tabernetes.proxy(target, method, path, headers, body ? new Uint8Array(body) : null);
        reply.postMessage(r, [r.body.buffer]);
      } catch (err) {
        reply.postMessage({ error: err.message });
      }
    });
    sw.startMessages();
  }

  // The worker only serves the terminal tabs of this page. Every tab that
  // used it says goodbye, and the worker unregisters when the last one is
  // gone. Tabs it still controls keep it until they close.
  let last = null;
  let host = null;
  addEventListener("pagehide", () => {
    last?.postMessage({ type: "tabernetes-bye" });
    last = null;
  });
  // Register each time: the worker may have unregistered in the meantime.
  async function activeWorker() {
    const reg = await sw.register(worker, { scope });
    if (!reg.active) {
      const w = reg.installing || reg.waiting;
      await new Promise((resolve) => w.addEventListener("statechange", () => w.state === "activated" && resolve()));
    }
    return (last = reg.active);
  }
  // The browser's client ID stays valid when the service worker restarts.
  async function hello() {
    const worker = await activeWorker();
    host = await new Promise((resolve, reject) => {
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
  }

  const urlOf = (target, path = "") => new URL(`${scope}${encodeURIComponent(host)}/${target}/${path}`, location.href).href;

  // openTab opens the target in a new tab. window.open needs the click
  // or key press that started it: open the tab first, the worker is ready
  // before the tab sends its request.
  async function openTab(target, path) {
    const tab = window.open("about:blank", "_blank");
    try {
      await hello();
    } catch (err) {
      tab?.close();
      throw err;
    }
    if (tab) tab.location.href = urlOf(target, path);
    return tab;
  }

  // The status line links every port of "kubectl port-forward" while it
  // listens, and the ports of the load balancers. Go calls this when the list
  // changes (tabernetes/forwards.go).
  let render = 0;
  globalThis.tabernetesForwards = async (list) => {
    if (!status) return;
    const current = ++render;
    if (list.length && sw) {
      try { await hello(); } catch (err) { console.error("tabernetes proxy:", err); return; }
    }
    if (current !== render) return;
    status.replaceChildren(...list.map(({ ip, port, target }) => {
      const address = `${ip || "localhost"}:${port}`;
      const label = `\u21C4 ${address} \u2192 ${target}`;
      if (!sw) {
        const el = document.createElement("span");
        el.className = "tabernetes-port";
        el.textContent = label;
        return el;
      }
      const a = document.createElement("a");
      a.className = "tabernetes-port";
      const { target: to } = parse(address);
      a.href = urlOf(to);
      a.target = "_blank";
      a.textContent = label;
      a.title = ip ? `Open ${address} in a new tab (the load balancer of the Service ${target})`
        : `Open ${address} of this tab in a new tab (kubectl port-forward to ${target})`;
      a.addEventListener("click", (e) => {
        e.preventDefault();
        openTab(to).catch((err) => console.error("tabernetes proxy:", err));
      });
      return a;
    }));
  };

  return {
    async proxy(args, { term }) {
      const to = args.length === 1 && parse(args[0]);
      if (!to) {
        term.writeln("usage: proxy <port> | <url>");
        term.writeln("Opens what listens on localhost:<port>, or an address of the cluster, in a new tab:");
        term.writeln(`  ${B("kubectl port-forward deploy/nginx 8080:80 &")}`);
        term.writeln(`  ${B("proxy 8080")}`);
        term.writeln(`  ${B("proxy 10.0.2.1")}               the EXTERNAL-IP of a Service (type LoadBalancer)`);
        term.writeln(`  ${B("proxy 10.0.1.1:30080")}         a NodePort`);
        term.writeln(`  ${B("proxy http://web.example.com")} the host of an Ingress or HTTPRoute`);
        return 2;
      }
      if (!sw) {
        term.writeln("proxy: this browser offers no service workers here (private mode?)");
        return 1;
      }
      let tab;
      try {
        tab = await openTab(to.target, to.path);
      } catch (err) {
        term.writeln(`proxy: ${err.message}`);
        return 1;
      }
      const url = urlOf(to.target, to.path);
      term.writeln(`${tab ? "Opened" : "Open"} ${url}`);
      term.writeln(DIM(`It shows ${/^\d+$/.test(to.target) ? `localhost:${to.target}` : args[0]} of this cluster and works while this tab is open.`));
      return 0;
    },
  };
}
