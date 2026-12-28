// The part of a node in the worker of its VM (podworker.ts, which runs it like a pod): its network, and the late
// layers of its image. The page side is vmnode.js.
import { layerFile } from "../vm/api/layers.mjs";
import { ip4, ip4u, qname } from "../vm/host/addr.mjs";
import { ICMP, PORT, TCP, UDP } from "../vm/host/flows.mjs";
import { Router } from "../vm/host/router.mjs";
import { nodeImages } from "./nodeimages.js";

/**
 * What podworker.ts gives to the network of a node.
 * @typedef {object} Host
 * @property {import("../vm/api/images.mjs").Images} images
 * @property {(image: object) => Promise<object>} openLayers opens the layers of an image for the machine
 * @property {(message: object) => void} post a message to Go
 * @property {() => number} nextID the id of a connection that the node opens
 * @property {Map<number, object>} conns the connections and flows, by id
 * @property {(id: number, conn: object) => void} wire passes the events of a TCP connection to the page
 * @property {(option: object, net: object) => void} setInternet
 * @property {import("../ctab/gateway.ts").Gateway} internet the way to the internet, while
 * @property {boolean} online says that there is one
 * @property {string} FETCH the address of what goes through fetch()
 * @property {Promise<MessagePort>} uplink the way to Go for the flows of the node, with nodePeer (links.ts) at its other end
 */

// The networks of the pods and of the nodes that are browsers (k8s/tabernetes/main.go), as
// the start of a number.
const PODS = 10 << 8 | 244, TABS = (100 << 16 | 80 << 8 | 1) >>> 0;
const AAAA = 28; // a type of DNS records
const PROTOCOLS = { [TCP]: "TCP", [UDP]: "UDP", [ICMP]: "ICMP" };

// The images that the node image brings (flannel, kube-proxy, CoreDNS) are more
// than half of it, and the kubelet starts without them. They are in its last
// layers, as many as this label says (node/Dockerfile). The VM starts once the
// other layers are there, and the agent asks this host for the files of the
// late ones (nodeimages.js).
const LATE_LAYERS = "io.tabernetes.late-layers", NODE_IMAGE = "node-image.tabernetes";
export const lateLayers = (config) => Number(config.Labels?.[LATE_LAYERS]) || 0;

// withLate calls use with the promises of the late layers.
async function withLate(host, m, image, use) {
  try {
    return await use(image.late);
  } catch (e) {
    // The connection broke, for example: the node asks again, so get what is
    // missing then.
    const again = await host.images.pull(m.containers[0].image, { later: lateLayers }).catch(() => null);
    if (again) image.late = again.late;
    throw e;
  }
}

// lateFile returns a file of the late layers, once its layer is there.
const lateFile = (host, m, image, path) => withLate(host, m, image, async (late) => {
  for (const layer of late) {
    const { data } = await host.images.store.files((await layer).id);
    const file = await layerFile(data.getFile ? await data.getFile() : data, path);
    if (file) return file;
  }
  return null;
});

// nodeNetwork is the network of a node (vmnode.js): the kube-apiserver is
// 100.80.0.1:6443, which the page connects, and the other addresses of
// 100.80.0.0/24 are the nodes in this and other tabs. Their IP packets go from
// worker to worker, as on a switch. It returns the router that the pods of the node are behind.
export function nodeNetwork(host, machine, m, image) {
  const net = machine.network;
  const layers = nodeImages({
    images: host.images, machine, open: host.openLayers,
    file: (path) => lateFile(host, m, image, path),
    late: () => withLate(host, m, image, async (late) => ({ layers: await Promise.all(late) })),
  });
  // Services are for kube-proxy. A pod may start before its rules are there, and
  // must not take us for the cluster DNS or for the web server that it asks.
  const elsewhere = (o, ip) => {
    if (!ip.startsWith("10.96.")) return false;
    queueMicrotask(() => o.reset(PORT));
    return true;
  };
  host.setInternet(m.internet, net);
  const toGateway = (ip) => host.online && ip !== host.FETCH && ip !== m.gateway;
  net.claimFlow = (flow) => {
    if (elsewhere(flow, flow.ip)) return true;
    if (!toGateway(flow.ip)) return false;
    queueMicrotask(() => host.internet.forward(flow));
    return true;
  };
  net.claimTCP = (c) => {
    // The Service kubernetes leaves the node only until kube-proxy has its
    // rules. Without an answer flannel, which starts first, ends and waits for
    // its restart.
    const ip = c.ip.join("."), to = `${ip}:${c.port}`;
    if (to !== `${m.gateway}:6443` && to !== "10.96.0.1:443") {
      if (elsewhere(c, ip)) return true;
      if (!toGateway(ip)) return false;
      queueMicrotask(() => host.internet.connect(c));
      return true;
    }
    const id = host.nextID();
    host.wire(id, c);
    host.post({ type: "dial", id, ip: m.gateway, port: 6443 });
    return true;
  };
  // The names that net.fetch below knows keep the address of fetch() (undefined), and there is no IPv6.
  net.resolveDNS = (q) => {
    if (!host.online) return undefined;
    const name = qname(q), type = name === null ? 0 : q[name.length + 15];
    return name === null || name === NODE_IMAGE || Object.hasOwn(m.mirrors, name) || type === AAAA ? undefined : host.internet.resolve(q);
  };
  // containerd asks the registries that have a mirror without TLS
  // (writeMirrors in node/agent/vm.go), and the request goes to the mirror.
  // So the node sees neither its address nor its login. A mirror allows a
  // page these headers only, and containerd sends more (User-Agent).
  net.fetch = (url, options) => {
    const asked = new URL(url), { host: name, pathname, search } = asked;
    if (name === NODE_IMAGE) return layers(asked, options);
    if (pathname.startsWith("/v2/") && Object.hasOwn(m.mirrors, name)) {
      const mirror = m.mirrors[name];
      url = new URL(mirror.url.replace(/\/+$/, "") + pathname + search, self.location.href).href;
      const headers = new Headers(mirror.headers);
      for (const h of ["accept", "range"]) if (options.headers.has(h)) headers.set(h, options.headers.get(h));
      options = { ...options, headers };
    }
    return fetch(url, options);
  };
  const nodes = new BroadcastChannel(`tabernetes-nodes-${m.cluster}`);
  const me = ip4u(ip4(m.ip));
  // flannel has no route to the pods of the tabs and of other browsers, which have no
  // flannel. So the node sends what is for them to its default gateway, us. Go decides about
  // each flow (nodenet.go), and the packets go to the worker of that pod.
  const router = new Router({
    gateway: m.gateway,
    deliver: (packet, mayDrop) => net.inject(packet, mayDrop),
    claim(flow, proto, from) {
      const id = host.nextID();
      host.conns.set(id, flow);
      void host.uplink.then((port) => port.postMessage({ id, proto: PROTOCOLS[proto], from, ip: flow.ip.join?.(".") ?? flow.ip, port: flow.port, via: "" }));
    },
  });
  router.defer = (fn) => net.defer(fn);
  net.claimIP = (packet, to) => {
    const u = ip4u(to), net24 = u >>> 8;
    if (net24 === me >>> 8) { // another node
      if (u === me) return false;
      nodes.postMessage({ to: u, packet: packet.slice() });
      return true;
    }
    if (u >>> 16 !== PODS && net24 !== TABS) return false;
    router.receive(packet);
    return true;
  };
  nodes.onmessage = ({ data }) => { if (data.to === me) net.inject(data.packet); };
  return router;
}
