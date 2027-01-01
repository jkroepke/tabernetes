// The part of a node in the worker of its VM (podworker.ts, which runs it like a pod): its network, and the late
// layers of its image. The page side is vmnode.ts.
import { layerFile } from "../vm/api/layers.ts";
import { ip4, ip4u, qname } from "../vm/host/addr.ts";
import { ICMP, PORT, TCP, UDP } from "../vm/host/flows.ts";
import { Router } from "../vm/host/router.ts";
import { nodeImages, type Layers } from "./nodeimages.ts";
import { nodeVolumes } from "./nodevolumes.ts";
import type { Machine } from "../vm/api/machine.ts";
import type { NodeHost } from "../ctab/podworker.ts";
import type { Flow, ImageConfig, PulledImage, StartMessage } from "../ctab/types.ts";

type Late = NonNullable<PulledImage["late"]>;
/** The mirrors of the registries in their order (mirrorEndpoint of vm/api/images.ts). */
type Mirrors = Record<string, { url: string; headers?: Record<string, string> }[]>;

// The networks of the pods and of the nodes that are browsers (k8s/tabernetes/main.go), as
// the start of a number.
const PODS = 10 << 8 | 244, TABS = (100 << 16 | 80 << 8 | 1) >>> 0;
const AAAA = 28; // a type of DNS records
const PROTOCOLS: Record<number, string> = { [TCP]: "TCP", [UDP]: "UDP", [ICMP]: "ICMP" };

// The images that the node image brings (flannel, kube-proxy, CoreDNS) are more
// than half of it, and the kubelet starts without them. They are in its last
// layers, as many as this label says (node/Dockerfile). The VM starts once the
// other layers are there, and the agent asks this host for the files of the
// late ones (nodeimages.ts).
const LATE_LAYERS = "io.tabernetes.late-layers", NODE_IMAGE = "node-image.tabernetes";
export const lateLayers = (config: ImageConfig) => Number(config.Labels?.[LATE_LAYERS]) || 0;

// withLate calls use with the promises of the late layers.
async function withLate<T>(host: NodeHost, m: StartMessage, image: PulledImage, use: (late: Late) => Promise<T>): Promise<T> {
  try {
    return await use(image.late!);
  } catch (e) {
    // The connection broke, for example: the node asks again, so get what is
    // missing then.
    const again = await host.images.pull(m.containers[0].image, { later: lateLayers }).catch(() => null);
    if (again) image.late = again.late;
    throw e;
  }
}

// lateFile returns a file of the late layers, once its layer is there: it does not wait for the others, which
// may still download. No two of them have the same file (node/Dockerfile).
export const lateFile = (host: NodeHost, m: StartMessage, image: PulledImage, path: string) => withLate<Blob | null>(host, m, image, async (late) => {
  const none = new Error("not in this layer");
  const found = late.map(async (layer) => {
    const { data } = await host.images.store.files((await layer).id);
    const file = await layerFile((data as FileSystemFileHandle).getFile ? await (data as FileSystemFileHandle).getFile() : data as Blob, path);
    if (!file) throw none;
    return file;
  });
  return Promise.any(found).catch((e: AggregateError) => {
    const failed = e.errors.find((why) => why !== none);
    if (failed) throw failed;
    return null;
  });
});

const VXLAN = 8472; // the port of flannel

// unpacked returns the IP packet in a VXLAN packet of flannel, or null for any other packet.
export function unpacked(p: Uint8Array) {
  const udp = (p[0] & 15) * 4, inner = udp + 8 + 8 + 14; // the headers of UDP, VXLAN and Ethernet
  if (p[9] !== UDP || (p[6] & 0x3f) << 8 | p[7] || p.length < inner + 20 || (p[udp + 2] << 8 | p[udp + 3]) !== VXLAN) return null;
  // the flag "there is a VNI", the VNI of flannel, and IPv4 inside
  const [flags, , , , vni2, vni1, vni0] = p.subarray(udp + 8);
  return flags === 8 && !vni2 && !vni1 && vni0 === 1 && p[inner - 2] === 8 && p[inner - 1] === 0 ? p.subarray(inner) : null;
}

// askMirrors sends a request of containerd to the mirrors of its registry, one after the other, until one has an
// answer. A manifest that a mirror does not know is an answer too, as for the pods of the tab (Pull.get in
// vm/api/images.ts). A mirror allows a page these headers only, and containerd sends more (User-Agent).
export async function askMirrors(mirrors: Mirrors[string], path: string, options: RequestInit & { headers: Headers }): Promise<Response> {
  for (const [i, mirror] of mirrors.entries()) {
    const last = i === mirrors.length - 1;
    const headers = new Headers(mirror.headers);
    for (const h of ["accept", "range"]) if (options.headers.has(h)) headers.set(h, options.headers.get(h)!);
    try {
      const r = await fetch(new URL(mirror.url.replace(/\/+$/, "") + path, globalThis.location?.href).href, { ...options, headers });
      if (last || r.ok || r.status === 404 && path.includes("/manifests/")) return r;
      void r.body?.cancel().catch(() => {}); // else it keeps its connection
    } catch (e) {
      if (last || options.signal?.aborted) throw e;
    }
  }
  throw new Error("no mirror");
}

// nodeNetwork is the network of a node (vmnode.ts): the kube-apiserver is
// 100.80.0.1:6443, which the page connects, and the other addresses of
// 100.80.0.0/24 are the nodes in this and other tabs. Their IP packets go from
// worker to worker, as on a switch. It returns the router that the pods of the node are behind.
export function nodeNetwork(host: NodeHost, machine: Machine, m: StartMessage, image: PulledImage) {
  const net = machine.network;
  const layers = nodeImages({
    images: host.images, machine, open: host.openLayers as (image: Layers) => ReturnType<NodeHost["openLayers"]>,
    file: (path) => lateFile(host, m, image, path),
    late: () => withLate(host, m, image, async (late) => ({ layers: await Promise.all(late) } as Layers)),
  });
  const volumes = nodeVolumes({ machine, store: host.volumeStore, key: m.volumeKey, opened: (open) => host.post({ type: "volumes", open }), onRemove: host.onRemoveVolume });
  // Services are for kube-proxy. A pod may start before its rules are there, and
  // must not take us for the cluster DNS or for the web server that it asks.
  const elsewhere = (o: { reset(code: number): void }, ip: string) => {
    if (!ip.startsWith("10.96.")) return false;
    queueMicrotask(() => o.reset(PORT));
    return true;
  };
  host.setInternet(m, net);
  const toGateway = (ip: string) => host.internet && ip !== host.FETCH && ip !== m.gateway;
  net.claimFlow = ((flow: Flow) => {
    if (elsewhere(flow, flow.ip)) return true;
    if (!toGateway(flow.ip)) return false;
    queueMicrotask(() => host.internet!.forward(flow));
    return true;
  }) as NonNullable<typeof net.claimFlow>;
  net.claimTCP = (c) => {
    // The Service kubernetes leaves the node only until kube-proxy has its
    // rules. Without an answer flannel, which starts first, ends and waits for
    // its restart.
    const ip = c.ip.join("."), to = `${ip}:${c.port}`;
    if (to !== `${m.gateway}:6443` && to !== "10.96.0.1:443") {
      if (elsewhere(c, ip)) return true;
      if (!toGateway(ip)) return false;
      queueMicrotask(() => host.internet!.connect(c));
      return true;
    }
    const id = host.nextID();
    host.wire(id, c);
    host.post({ type: "dial", id, ip: m.gateway, port: 6443 });
    return true;
  };
  // The names that net.fetch below knows keep the address of fetch() (undefined), and there is no IPv6.
  net.resolveDNS = (q) => {
    if (!host.internet) return undefined;
    const name = qname(q), type = name === null ? 0 : q[name.length + 15];
    return name === null || name === NODE_IMAGE || Object.hasOwn(m.mirrors!, name) || type === AAAA ? undefined : host.internet!.resolve(q);
  };
  // containerd asks the registries that have a mirror without TLS
  // (writeMirrors in node/agent/vm.go), and the request goes to the mirrors.
  // So the node sees neither their addresses nor their logins.
  net.fetch = (url: any, options: any) => {
    const asked = new URL(url), { host: name, pathname, search } = asked;
    if (name === NODE_IMAGE) return volumes(asked, options) ?? layers(asked, options);
    if (pathname.startsWith("/v2/") && Object.hasOwn(m.mirrors!, name)) return askMirrors((m.mirrors as Mirrors)[name], pathname + search, options);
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
    claim(flow: any, proto, from) {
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
    // flannel sends what is for the pods of a node in Docker to the address that the node has there. This
    // is not its network, so the packet goes on like the one for the pod of a tab.
    const inner = unpacked(packet);
    if (inner && (inner[16] << 8 | inner[17]) === PODS) {
      router.receive(inner);
      return true;
    }
    if (u >>> 16 !== PODS && net24 !== TABS) return false;
    router.receive(packet);
    return true;
  };
  nodes.onmessage = ({ data }) => { if (data.to === me) net.inject(data.packet); };
  return router;
}
