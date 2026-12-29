// The way from pod to pod: IP packets go from the kernel of one pod to the kernel of the other
// (TCP, UDP and ping), and this is what the node of a cluster does with them in between. The
// page decides about the first packet of a flow (forward, reset or drop: Services and
// NetworkPolicies are its business); the packets after it follow that decision, as with
// conntrack. For a Service, the node of the client writes the address of the endpoint into
// the packets, and the address of the Service into the answers.
//
// Every pod has an object of this kind, and a link to each pod that it talks to: a function that
// takes frames for the other side. A link keeps the order, and loses nothing inside of a browser.
//
// No Node.js API in here.
import type { Network } from "./tcpip.ts";
import type { Bytes, Link } from "./types.ts";

export const ICMP = 1, TCP = 6, UDP = 17;
const ETH_HEADER = 14, UDP_HEADER = 8;
const FIN = 1, SYN = 2, RST = 4, ACK = 16;
const ECHO_REPLY = 0, UNREACHABLE = 3, ECHO = 8;
// the codes of UNREACHABLE
export const HOST = 1, PORT = 3;

// The timeouts of nf_conntrack, in ms: a UDP flow without an answer, one with answers for
// more than UDP_NEW, and a TCP connection that nobody answers or that both sides closed.
const UDP_TIMEOUT = 30000, UDP_STREAM_TIMEOUT = 120000, UDP_NEW = 2000, TCP_TIME_WAIT = 120000;
export const SWEEP = 10000;
// the flows that one other side may open: one that floods this side with them fills its memory
const MAX_FROM = 65536;
// bytes that wait for the decision of the page, per flow (unres_qlen_bytes of Linux)
const HELD = 212992;

const now = () => performance.now();
const key = (proto: number, podPort: number, ip: number, port: number) => `${proto} ${podPort} ${ip}:${port}`;

export const dotted = (ip: number) => `${ip >>> 24}.${ip >>> 16 & 255}.${ip >>> 8 & 255}.${ip & 255}`;
const bytes = (ip: number) => [ip >>> 24, ip >>> 16 & 255, ip >>> 8 & 255, ip & 255];
export const number = (s: string) => s.split(".").reduce((n, x) => n * 256 + Number(x), 0);

// the internet checksum (RFC 1071) of b[from..to)
export function checksum(b: Uint8Array, from: number, to: number) {
  let sum = 0;
  const end = from + ((to - from) & ~1);
  for (let i = from; i < end; i += 2) sum += b[i] << 8 | b[i + 1];
  if (end < to) sum += b[end] << 8;
  while (sum >>> 16) sum = (sum & 0xffff) + (sum >>> 16);
  return ~sum & 0xffff;
}

/** Writes the checksum of the IP header of a frame. */
export function sealIP(v: DataView, b: Uint8Array) {
  v.setUint16(24, 0);
  v.setUint16(24, checksum(b, ETH_HEADER, ETH_HEADER + (b[14] & 15) * 4));
}

/** The packets between a port of the pod and one of another address. */
export class Flow {
  declare flows: Flows;
  declare proto: number;
  declare podPort: number;
  declare address: number;
  declare port: number;
  declare key: string;
  declare peer: number;
  declare peerPort: number;
  declare link: Link | null;
  declare source: number;
  declare sourcePort: number;
  declare peerKey: string;
  declare pending: boolean;
  declare stale: boolean;
  declare held: Bytes[];
  declare heldSize: number;
  declare started: number;
  declare used: number;
  declare answered: boolean;
  declare closed: number;
  declare nextIn: number | null;
  declare nextOut: number | null;
  /** the link that opened it */
  declare opener: Link | null;

  /**
   * @param ip the other side, as the pod sees it (`port` too)
   */
  constructor(flows: Flows, proto: number, podPort: number, ip: number, port: number) {
    this.flows = flows;
    this.proto = proto;
    this.podPort = podPort;
    this.address = ip;
    this.port = port;
    this.key = key(proto, podPort, ip, port);
    // the other side as it is, another address behind a Service, and the way to it
    this.peer = 0;
    this.peerPort = 0;
    this.link = null;
    // the pod as the other side sees it: the gateway when a pod reaches itself through a
    // Service (kube-proxy masquerades that), another port when two flows would look the same
    this.source = 0;
    this.sourcePort = 0;
    this.peerKey = "";
    this.pending = true; // the page has not decided yet
    this.stale = false; // it must decide again (Flows.recheck)
    this.held = [];
    this.heldSize = 0;
    this.started = this.used = now();
    this.answered = false;
    this.closed = 0; // the sides of a TCP connection that sent a FIN: 1 the pod, 2 the other
    this.nextIn = this.nextOut = null; // the sequence numbers after the last segment
    this.opener = null;
  }

  /** the address that the pod sent to */
  get ip() { return dotted(this.address); }
  /** "ip:port" of the endpoint, when the page is asked again (Flows.recheck) */
  get via() { return this.peer ? `${dotted(this.peer)}:${this.peerPort}` : ""; }

  get expired() {
    const idle = now() - this.used;
    if (this.proto === TCP) return (this.closed === 3 || !this.answered || this.nextOut === null) && idle > TCP_TIME_WAIT;
    return idle > (this.answered && this.used - this.started > UDP_NEW ? UDP_STREAM_TIMEOUT : UDP_TIMEOUT);
  }

  hold(f: Bytes) {
    if (this.heldSize + f.length > HELD) return;
    this.held.push(f);
    this.heldSize += f.length;
  }

  /**
   * The packets of this flow go to a port of another pod.
   * @param link to that pod; null: it is this one
   */
  forward(ip: string, port: number, link: Link | null) {
    if (!this.pending) return;
    this.flows.bind(this, number(ip), port, link);
    for (const f of this.held.splice(0)) this.send(f);
    this.heldSize = 0;
  }

  // The page decides again. What it says about the other side may be the same as before.
  renew(f: Bytes) {
    this.pending = true;
    this.hold(f);
  }

  /** Refuses the flow: the pod gets an ICMP message, or a RST on TCP. */
  reset(code = PORT) {
    if (!this.pending) return;
    this.flows.forget(this);
    for (const f of this.held.splice(0)) this.flows.net.refuse(f, code);
  }

  /** No answer: the next packet of the pod asks the page again. */
  drop() {
    if (this.pending) this.flows.forget(this);
  }

  /** The gateway answers a ping in place of a host that takes no packets (Network.pong). */
  accept() {
    if (!this.pending) return;
    this.flows.forget(this);
    for (const f of this.held.splice(0)) this.flows.net.pong(f);
  }

  // a packet of the pod
  send(f: Bytes) {
    this.used = now();
    if (this.pending) { this.hold(f); return; }
    const v = new DataView(f.buffer, f.byteOffset, f.length), at = ETH_HEADER + (f[14] & 15) * 4;
    v.setUint32(26, this.source);
    v.setUint32(30, this.peer);
    if (this.proto !== ICMP) {
      v.setUint16(at, this.sourcePort);
      v.setUint16(at + 2, this.peerPort);
    }
    sealIP(v, f);
    if (this.proto === TCP) this.nextOut = this.#segment(f, v, at, 1);
    this.flows.transmit(this.link, f);
  }

  // a packet of the other side, with the addresses that it knows
  receive(f: Bytes, v: DataView, at: number) {
    this.used = now();
    this.answered = true;
    v.setUint32(26, this.address);
    v.setUint32(30, this.flows.address);
    if (this.proto !== ICMP) {
      v.setUint16(at, this.port);
      v.setUint16(at + 2, this.podPort);
    }
    sealIP(v, f);
    if (this.proto === TCP) this.nextIn = this.#segment(f, v, at, 2);
    this.flows.deliver(f, this.proto !== TCP);
  }

  #segment(f: Bytes, v: DataView, at: number, side: number) {
    const flags = f[at + 13], end = ETH_HEADER + v.getUint16(16);
    if (flags & FIN) this.closed |= side;
    if (flags & RST) this.flows.forget(this);
    const next = (v.getUint32(at + 4) + end - at - (f[at + 12] >> 4) * 4 + (flags & SYN ? 1 : 0) + (flags & FIN ? 1 : 0)) >>> 0;
    // a segment that was sent again does not count
    const last = side === 1 ? this.nextOut : this.nextIn;
    return last === null || (next - last | 0) > 0 ? next : last;
  }
}

/** The packet in an ICMP error: where it and its ports are, and what they say. */
interface Inner { inner: number; ports: number; proto: number; from: number; to: number; fromPort: number; toPort: number }

/** The flows between one pod and the others. */
export class Flows {
  declare net: Network;
  declare flows: Map<string, Flow>; // key as the pod sees it -> Flow
  declare peers: Map<string, Flow>; // key as the other side sees it -> Flow
  declare opened: WeakMap<Link, number>; // how many flows the other side of a link has opened here
  declare nextSweep: number;
  declare address: number; // of the pod (Network.setAddress)
  declare gateway: number;

  /** @param net of the pod */
  constructor(net: Network) {
    this.net = net;
    this.flows = new Map(); // key as the pod sees it -> Flow
    this.peers = new Map(); // key as the other side sees it -> Flow
    this.opened = new WeakMap();
    this.nextSweep = 0;
    this.address = this.gateway = 0; // of the pod (Network.setAddress)
  }

  /** The pod behind a link is gone. Its connections end, as when its kernel closed them. */
  unlink(link: Link) {
    for (const flow of [...this.flows.values()]) {
      if (flow.link !== link || flow.pending) continue;
      this.forget(flow);
      if (flow.proto === TCP && flow.closed !== 3) {
        this.net.sendTCP(bytes(flow.address), flow.port, flow.podPort,
          { flags: RST | ACK, seq: flow.nextIn ?? 0, ack: flow.nextOut ?? 0, window: 0 });
      }
    }
  }

  /**
   * Endpoints of Services changed: the next packet of a flow through a Service asks the page
   * again (with `via`, so that an endpoint that is still there stays). kube-proxy deletes the
   * conntrack entries of UDP flows to an endpoint that is gone; TCP connections stay.
   */
  recheck() {
    for (const flow of this.flows.values()) {
      if (flow.proto === UDP && !flow.pending && (flow.peer !== flow.address || flow.peerPort !== flow.port)) flow.stale = true;
    }
  }

  /** the flow of a packet of the pod (ip is a number), or undefined */
  find(proto: number, podPort: number, ip: number, port: number) {
    if (!this.flows.size) return undefined;
    const flow = this.flows.get(key(proto, podPort, ip, port));
    if (!flow?.expired) return flow;
    this.forget(flow);
    return undefined;
  }

  /**
   * A new flow of the pod: the page decides, and the frame waits for it.
   */
  open(proto: number, podPort: number, ip: number, port: number, frame: Bytes) {
    this.sweep();
    const flow = new Flow(this, proto, podPort, ip, port);
    this.flows.set(flow.key, flow);
    flow.hold(frame);
    return flow;
  }

  /** the page has decided where the packets of a flow go */
  bind(flow: Flow, peer: number, peerPort: number, link: Link | null) {
    if (flow.peerKey && this.peers.get(flow.peerKey) === flow) this.peers.delete(flow.peerKey);
    flow.pending = flow.stale = false;
    flow.peer = peer;
    flow.peerPort = peerPort;
    flow.link = link;
    flow.source = peer === this.address ? this.gateway : this.address;
    // another flow has the same addresses and ports on that side (one through the Service, one
    // to the pod itself): this one gets another port, as the NAT of Linux does it
    const taken = (port: number) => {
      flow.peerKey = key(flow.proto, port, peer, peerPort);
      return this.peers.has(flow.peerKey) || (flow.source !== this.address && this.net.connections.has(`${peerPort} ${dotted(flow.source)}:${port}`));
    };
    let port = flow.podPort;
    for (let i = 0; taken(port) && i < 64512; i++) port = port < 65535 ? port + 1 : 1024;
    flow.sourcePort = port;
    this.peers.set(flow.peerKey, flow);
  }

  /** whether a port of another address talks to that port of the pod */
  taken(proto: number, podPort: number, ip: number, port: number) { return this.flows.has(key(proto, podPort, ip, port)); }

  forget(flow: Flow) {
    if (this.flows.get(flow.key) === flow && this.flows.delete(flow.key) && flow.opener) this.opened.set(flow.opener, this.opened.get(flow.opener)! - 1);
    if (this.peers.get(flow.peerKey) === flow) this.peers.delete(flow.peerKey);
  }

  /** forgets the flows that timed out, now and then */
  sweep() {
    const t = now();
    if (t < this.nextSweep) return;
    this.nextSweep = t + SWEEP;
    for (const flow of this.flows.values()) if (flow.expired) this.forget(flow);
  }

  transmit(link: Link | null, f: Bytes) {
    if (link) link(f);
    else this.receive(f, null);
  }

  deliver(f: Bytes, mayDrop: boolean) {
    f.set(this.net.podMAC, 0);
    f.set(this.net.mac, 6);
    this.net.deliver(f, mayDrop);
  }

  /**
   * A frame that came over a link.
   * @param f in a buffer of its own
   * @param link for the answers
   */
  receive(f: Bytes, link: Link | null) {
    const v = new DataView(f.buffer, f.byteOffset, f.length), proto = f[23], at = ETH_HEADER + (f[14] & 15) * 4;
    const ip = v.getUint32(26);
    let port, podPort;
    if (proto !== ICMP) {
      port = v.getUint16(at);
      podPort = v.getUint16(at + 2);
    } else if (f[at] === ECHO || f[at] === ECHO_REPLY) {
      port = podPort = v.getUint16(at + 4);
    } else {
      this.#errorFor(f, v, at);
      return;
    }
    let flow = this.peers.get(key(proto, podPort, ip, port));
    if (flow?.expired) { this.forget(flow); flow = undefined; }
    // a new connection on the ports of one that ended
    if (flow && proto === TCP && flow.closed && (f[at + 13] & (SYN | ACK)) === SYN) { this.forget(flow); flow = undefined; }
    if (!flow) {
      this.sweep();
      // The page of the other side has allowed it. Both sides may start at the same time: then
      // what the pod sends is an answer already.
      flow = this.flows.get(key(proto, podPort, ip, port));
      if (flow?.pending) flow.forward(dotted(ip), port, link);
      else {
        if (flow) this.forget(flow);
        const opened = link && this.opened.get(link) || 0;
        if (opened >= MAX_FROM) return;
        flow = new Flow(this, proto, podPort, ip, port);
        flow.opener = link;
        if (link) this.opened.set(link, opened + 1);
        this.flows.set(flow.key, flow);
        this.bind(flow, ip, port, link);
      }
    }
    flow.receive(f, v, at);
  }

  // The packet in an ICMP error is one of the flow, on its way from `from` to `to`.
  #inner(v: DataView, at: number) {
    const inner = at + 8;
    if (v.byteLength < inner + 28 || v.getUint8(inner) >> 4 !== 4) return null;
    const ports = inner + (v.getUint8(inner) & 15) * 4;
    if (v.byteLength < ports + UDP_HEADER) return null;
    return { inner, ports, proto: v.getUint8(inner + 9), from: v.getUint32(inner + 12), to: v.getUint32(inner + 16), fromPort: v.getUint16(ports), toPort: v.getUint16(ports + 2) };
  }

  #rewriteInner(f: Bytes, v: DataView, at: number, i: Inner, from: number, fromPort: number, to: number, toPort: number) {
    v.setUint32(i.inner + 12, from);
    v.setUint32(i.inner + 16, to);
    v.setUint16(i.ports, fromPort);
    v.setUint16(i.ports + 2, toPort);
    v.setUint16(i.inner + 10, 0);
    v.setUint16(i.inner + 10, checksum(f, i.inner, i.ports));
    v.setUint16(at + 2, 0);
    v.setUint16(at + 2, checksum(f, at, ETH_HEADER + v.getUint16(16)));
    sealIP(v, f);
  }

  /** An ICMP error of the pod (a closed UDP port) goes to who sent the packet. True: it was one. */
  sendError(f: Bytes, v: DataView, at: number) {
    const i = this.#inner(v, at), flow = i && this.flows.get(key(i.proto, i.toPort, i.from, i.fromPort));
    if (!flow || flow.pending) return false;
    v.setUint32(26, flow.source);
    v.setUint32(30, flow.peer);
    this.#rewriteInner(f, v, at, i, flow.peer, flow.peerPort, flow.source, flow.sourcePort);
    this.transmit(flow.link, f);
    return true;
  }

  // an ICMP error about a packet of the pod: it comes from the address that the pod knows
  #errorFor(f: Bytes, v: DataView, at: number) {
    const i = this.#inner(v, at), flow = i && this.peers.get(key(i.proto, i.fromPort, i.to, i.toPort));
    if (!flow) return;
    if (v.getUint32(26) === flow.peer) v.setUint32(26, flow.address);
    v.setUint32(30, this.address);
    this.#rewriteInner(f, v, at, i, this.address, flow.podPort, flow.address, flow.port);
    this.deliver(f, true);
  }
}

/** whether an ICMP message is about another packet */
export const isError = (type: number) => type === UNREACHABLE || type === 4 || type === 11 || type === 12;
