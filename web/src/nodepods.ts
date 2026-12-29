// The way between the pods in the browsers and those on a node of join --docker. The agent of the node sends what its
// kernel routes to a browser as IP packets over a data channel "pods" (node/agent/podnet.go), many in one message. Here they
// come to a Router, as the packets of a node in a tab do in the worker of its VM (ntab/nodenet.ts): Go decides about each
// flow (k8s/tabernetes/nodenet.go), and the packets go to the worker of the pod.
//
// This runs where the control plane does, in the shared worker. So the connections of the pods outlive the tab whose
// WebRTC connection carries them, and an outage.
import { HELLO, PODS, nodeDown, nodeUp } from "../../ctab/nodegateway.ts";
import { peer, podLinks, ranges, type NodePeer } from "../../ctab/links.ts";
import { ICMP, TCP, UDP, number } from "../../vm/host/flows.ts";
import { Router, toWire, type NewFlow } from "../../vm/host/router.ts";

type Bytes = Uint8Array<ArrayBuffer>;
/** Makes a data channel to the node, through that tab if it can. */
type Open = (label: string, tab?: string) => Promise<MessagePort>;

const PACKETS = 9; // the type of a message
const BATCH = 32 << 10; // bytes in a message
const HELD = 256 << 10; // bytes of TCP that wait for a full channel
const TIMEOUT = 15000;
const MTU = 1450; // of the pods of a node, with flannel
const QUIET = 75000; // the agent says hello every 30 s
const RETRY = 1000, RETRY_MAX = 30000;
// the networks of the pods and of the nodes (k8s/tabernetes/main.go), as the start of a number
const POD_NET = 10 << 8 | 244, NODE_NET = (100 << 16 | 80 << 8) >>> 0, TAB_NET = NODE_NET + 1;
// Who sends the ICMP errors. The node has 100.80.0.1 itself (the kube-apiserver), so its kernel takes nothing from there.
const GATEWAY = "100.80.1.0";
const PROTOCOLS: Record<number, string> = { [TCP]: "TCP", [UDP]: "UDP", [ICMP]: "ICMP" };

const ways = new Map<string, NodePods>(); // by the name of the node
const connected = new Set<string>();

/** A tab is connected to the node. */
export async function nodeConnected(name: string, open: Open) {
  connected.add(name);
  const features = await nodeUp(name, open);
  if (features === null || !connected.has(name)) return;
  let way = ways.get(name);
  if (!(features & PODS)) {
    // The node came back with an older image. Go closes the way and takes the one through the kubelet again.
    if (way && !way.closed) globalThis.tabernetes?.nodeNetwork(name, null);
    ways.delete(name);
    return;
  }
  if (!way || way.closed) {
    way = new NodePods();
    // Go does not know the node anymore if there is nothing
    const node = globalThis.tabernetes?.nodeNetwork(name, way.peer);
    if (!node) return;
    way.start(node.ip, node.cluster);
    ways.set(name, way);
  }
  way.up(open);
}

/** No tab is connected to the node anymore. Its connections wait: a paired one may come back. */
export function nodeLost(name: string) {
  connected.delete(name);
  nodeDown(name);
  ways.get(name)?.down();
}

/** A tab that was connected to the node is not anymore, another one is: it may have carried the packets. */
export function nodeMoved(name: string) { ways.get(name)?.renew(); }

// Whether that is one whole packet from another node to this one. A browser of somebody else may send anything (web/src/guest.ts).
function fromNode(p: unknown, me: number) {
  // the last fragment of a datagram may have a single byte of data
  const least = !(p instanceof Uint8Array) ? Infinity : (p[6] & 0x1f) << 8 | p[7] ? 21 : p[9] === TCP ? 40 : 28;
  if (!(p instanceof Uint8Array) || p.length < least || p[0] !== 0x45 || (p[2] << 8 | p[3]) !== p.length) return false;
  const v = new DataView(p.buffer, p.byteOffset), from = v.getUint32(12);
  return v.getUint32(16) === me && from !== me && from >>> 8 === NODE_NET && (from & 255) !== 1;
}

export class NodePods {
  closed = false; // by Go: the node left the cluster
  readonly peer: NodePeer;
  #open: Open | null = null; // null: no tab is connected
  #port: MessagePort | null = null;
  #full = false;
  #quiet: ReturnType<typeof setTimeout> | undefined;
  #retry: ReturnType<typeof setTimeout> | undefined;
  #delay = RETRY;
  #trying = false;
  #again = false; // renew came meanwhile
  #out: Uint8Array[] = [];
  #size = 0;
  #me = 0;
  #nodes: BroadcastChannel | null = null;
  readonly #router: Router;

  constructor() {
    const flows = new Map<number, NewFlow>();
    let last = 0;
    const answered = (id: number) => { const f = flows.get(id); flows.delete(id); return f; };
    const router = this.#router = new Router({
      gateway: GATEWAY,
      deliver: (packet) => this.#send(packet),
      claim: (flow, proto, from) => {
        const id = ++last, { ip } = flow;
        flows.set(id, flow);
        const ask = this.peer.ondial;
        if (ask) ask(id, PROTOCOLS[proto], from, typeof ip === "string" ? ip : ip.join("."), flow.port, "");
        else queueMicrotask(() => answered(id)?.drop());
      },
    });
    // Go decides about a flow to this node, but the other side sends the packets as it likes, also a browser of somebody
    // else: nothing goes to an address that the node does not have (podLinks looks at the one it comes from).
    const { receive, unlink } = router.flows;
    let mine: ReturnType<typeof ranges> | null = null;
    router.flows = {
      unlink,
      receive: (f, link) => {
        mine ??= this.peer.from ? ranges(this.peer.from) : null;
        const to = (f[30] << 24 | f[31] << 16 | f[32] << 8 | f[33]) >>> 0;
        if (mine?.some(([first, last]) => to >= first && to <= last)) receive(f, link);
      },
    };
    // What arrives in a message is through at once, so nothing waits when it goes on as one message.
    const links = podLinks(() => router, true);
    this.peer = Object.assign(peer((m: any) => {
      switch (m.type) {
        case "link": links.add(m.link, m.port, m.from ?? []); break;
        case "unlink": links.remove(m.link); break;
        case "forward": answered(m.id)?.forward(m.ip, m.port, links.sender(m.link)); break;
        case "refuse": answered(m.id)?.reset(m.noHost ? 1 : 3); break;
        case "answer": answered(m.id)?.accept(); break;
        default: answered(m.id)?.drop(); // drop, and outside: a node has its own way there
      }
    }), { ondial: null, close: () => this.close() });
  }

  /** ip: of the node. The nodes in this browser have a switch of their own (nodeNetwork in ntab/nodenet.ts). */
  start(ip: string, cluster: string) {
    this.#me = number(ip);
    this.#nodes = new BroadcastChannel(`tabernetes-nodes-${cluster}`);
    this.#nodes.onmessage = ({ data }) => { if (data.to === this.#me && fromNode(data.packet, this.#me)) this.#sendWhole(data.packet); };
  }

  up(open: Open) {
    const back = !this.#open;
    this.#open = open;
    if (back || !this.#port) this.renew();
  }

  down() {
    this.#open = null;
    clearTimeout(this.#retry);
  }

  /** Makes a new channel. The old one stays in use until the agent has answered on the new one. */
  renew() {
    clearTimeout(this.#retry);
    if (this.closed || !this.#open) return;
    if (this.#trying) { this.#again = true; return; }
    this.#trying = true;
    this.#again = false;
    this.#connect(this.#open).then((port) => {
      this.#trying = false;
      if (this.closed) { hangUp(port); return; }
      const old = this.#port;
      this.#port = port;
      this.#full = false;
      this.#delay = RETRY;
      this.#heard();
      port.onmessage = ({ data }) => this.#receive(port, data);
      if (old) hangUp(old);
      this.#flush();
      if (this.#again) this.renew();
    }, () => {
      this.#trying = false;
      if (this.closed || !this.#open) return;
      this.#retry = setTimeout(() => this.renew(), this.#again ? 0 : this.#delay);
      this.#delay = Math.min(this.#delay * 2, RETRY_MAX);
    });
  }

  async #connect(open: Open) {
    const port = await open("pods");
    return new Promise<MessagePort>((resolve, reject) => {
      const end = () => { clearTimeout(timer); hangUp(port); reject(new Error("the node does not answer")); };
      const timer = setTimeout(end, TIMEOUT);
      port.onmessage = ({ data }) => {
        if (data === null) { end(); return; }
        if (!(data instanceof ArrayBuffer) || new Uint8Array(data)[0] !== HELLO) return;
        clearTimeout(timer);
        resolve(port);
      };
      // The agent does not begin: Chromium loses a message that comes right when the channel opens.
      port.postMessage(Uint8Array.of(HELLO).buffer);
    });
  }

  #heard() {
    clearTimeout(this.#quiet);
    this.#quiet = setTimeout(() => { this.#heard(); this.renew(); }, QUIET);
  }

  #receive(port: MessagePort, data: ArrayBuffer | { full: boolean } | null) {
    if (port !== this.#port) return;
    if (data === null) {
      this.#port = null;
      clearTimeout(this.#quiet);
      port.close();
      // not at once: what ended it may do that again
      if (this.#open && !this.closed) this.#retry = setTimeout(() => this.renew(), RETRY);
      return;
    }
    if (!(data instanceof ArrayBuffer)) {
      this.#full = data.full;
      this.#flush();
      return;
    }
    this.#heard();
    const b = new Uint8Array(data);
    if (b[0] !== PACKETS) return;
    for (let at = 1; at + 20 <= b.length;) {
      const size = b[at + 2] << 8 | b[at + 3];
      if (size < 20 || at + size > b.length) return;
      this.#fromNode(b.subarray(at, at + size));
      at += size;
    }
  }

  #fromNode(packet: Bytes) {
    const to = (packet[16] << 24 | packet[17] << 16 | packet[18] << 8 | packet[19]) >>> 0, net24 = to >>> 8;
    if (net24 === NODE_NET) { // a node of join --here, or another one of docker
      if (to !== this.#me) this.#nodes?.postMessage({ to, packet: packet.slice() });
    } else if (to >>> 16 === POD_NET || net24 === TAB_NET) this.#router.receive(packet);
  }

  // The kernel of a node in the browser leaves the checksums to its host, and gives it TCP segments of up to 64 KiB. Only
  // what it has cut into fragments itself is complete.
  #sendWhole(packet: Uint8Array) {
    if ((packet[6] & 0x3f) << 8 | packet[7]) { this.#send(packet); return; }
    const frame = new Uint8Array(14 + packet.length);
    frame.set(packet, 14);
    toWire(frame, MTU, (p) => this.#send(p));
  }

  // The packets of one task go in messages together. Without a channel they get lost. When it is slower than the pods, some wait
  // here, and TCP, which learns the speed from a lost packet, leaves room for the others: a ping has nobody who sends it again.
  #send(packet: Uint8Array) {
    if (!this.#port || this.#full && this.#size + packet.length > (packet[9] === TCP ? HELD : 2 * HELD)) return;
    if (!this.#out.length) queueMicrotask(() => this.#flush());
    // a packet may be a view of a frame that is used again
    this.#out.push(packet.slice());
    this.#size += packet.length;
    if (this.#size >= BATCH) this.#flush();
  }

  #flush() {
    if (!this.#port || this.#full) return;
    for (let i = 0; i < this.#out.length;) {
      let size = 1, end = i;
      while (end < this.#out.length && (end === i || size + this.#out[end].length <= BATCH)) size += this.#out[end++].length;
      const m = new Uint8Array(size);
      m[0] = PACKETS;
      for (let at = 1; i < end; at += this.#out[i++].length) m.set(this.#out[i], at);
      this.#port.postMessage(m.buffer, [m.buffer]);
    }
    this.#out = [];
    this.#size = 0;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.peer.ondial = null;
    this.peer.leave();
    this.down();
    clearTimeout(this.#quiet);
    if (this.#port) hangUp(this.#port);
    this.#port = null;
    this.#nodes?.close();
  }
}

function hangUp(port: MessagePort) {
  port.onmessage = null;
  port.postMessage(null);
  port.close();
}
