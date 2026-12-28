// proxy <port> opens what listens on localhost:<port> of the in-browser
// cluster (kubectl port-forward) in a new tab, proxy <url> an address of the
// cluster: a load balancer, a NodePort, the host of an Ingress or HTTPRoute. A
// service worker (web/proxy-sw.js, served as /tabernetes-proxy/sw.js) catches the
// requests of that tab and posts them here; Go runs them against its in-process
// network (proxyhost.ts).
import { parse, type ProxyHost } from "./proxyhost.ts";
import type { BuiltinContext } from "./types.ts";

const B = (s: string) => `\x1b[1m${s}\x1b[0m`;
const DIM = (s: string) => `\x1b[2m${s}\x1b[0m`;

export function proxyBuiltins({ host, status }: { host?: ProxyHost | null; status?: HTMLElement } = {}) {
  // openTab opens the target in a new tab. window.open needs the click
  // or key press that started it: open the tab first, the worker is ready
  // before the tab sends its request.
  async function openTab(target: string, path?: string) {
    const tab = window.open("about:blank", "_blank");
    try {
      await host!.hello();
    } catch (err) {
      tab?.close();
      throw err;
    }
    if (tab) tab.location.href = host!.urlOf(target, path);
    return tab;
  }

  // The status line links every port of "kubectl port-forward" while it
  // listens, and the ports of the load balancers. Go calls this when the list
  // changes (tabernetes/forwards.go).
  let render = 0;
  globalThis.tabernetesForwards = async (list) => {
    if (!status) return;
    const current = ++render;
    if (list.length && host) {
      try { await host.hello(); } catch (err) { console.error("tabernetes proxy:", err); return; }
    }
    if (current !== render) return;
    status.replaceChildren(...list.map(({ ip, port, target }) => {
      const address = `${ip || "localhost"}:${port}`;
      const label = `\u21C4 ${address} \u2192 ${target}`;
      if (!host) {
        const el = document.createElement("span");
        el.className = "tabernetes-port";
        el.textContent = label;
        return el;
      }
      const a = document.createElement("a");
      a.className = "tabernetes-port";
      const { target: to } = parse(address)!;
      a.href = host.urlOf(to);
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
    async proxy(args: string[], { term }: BuiltinContext) {
      const to = args.length === 1 && parse(args[0]);
      if (!to) {
        term.writeln("usage: proxy <port> | <url>");
        term.writeln("Opens what listens on localhost:<port>, or an address of the cluster, in a new tab:");
        term.writeln(`  ${B("kubectl port-forward deploy/nginx 8080:80 &")}`);
        term.writeln(`  ${B("proxy 8080")}`);
        term.writeln(`  ${B("proxy web")}                    a Service, in another namespace: web.<namespace>`);
        term.writeln(`  ${B("proxy 10.0.2.1")}               the EXTERNAL-IP of a Service (type LoadBalancer)`);
        term.writeln(`  ${B("proxy 100.80.1.1:30080")}         a NodePort`);
        term.writeln(`  ${B("proxy http://web.example.com")} the host of an Ingress or HTTPRoute`);
        return 2;
      }
      if (!host) {
        term.writeln("proxy: this browser offers no service workers here (private mode?)");
        return 1;
      }
      let tab;
      try {
        tab = await openTab(to.target, to.path);
      } catch (err) {
        term.writeln(`proxy: ${(err as Error).message}`);
        return 1;
      }
      const url = host.urlOf(to.target, to.path);
      term.writeln(`${tab ? "Opened" : "Open"} ${url}`);
      term.writeln(DIM(`It shows ${/^\d+$/.test(to.target) ? `localhost:${to.target}` : args[0]} of this cluster and works while this tab is open.`));
      return 0;
    },
  };
}
