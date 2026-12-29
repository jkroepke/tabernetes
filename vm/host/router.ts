// The way between the pods of a real node (a kernel with pods behind it) and the pods
// that have a kernel each. For the kernel of the node, this is its default gateway: a packet
// for a pod that is on none of the nodes of flannel comes here (receive), and what the other
// pods send goes to the node as a packet from the wire (deliver).
//
// The packets between two kernels are the business of flows.ts, which knows one pod. So
// every address of the node that has something to say gets a Network of its own, and the page
// decides about its flows as it does for the other pods.
//
// A node passes packets on to its pods, which have a smaller MTU, and maybe to other nodes. So
// it gets them as from a real network: with their checksums, and none is larger than the MTU.
//
// No Node.js API in here.
import { ICMP, SWEEP, TCP, UDP, checksum, dotted, isError, sealIP } from "./flows.ts";
import { Network } from "./tcpip.ts";
import type { Flow } from "./flows.ts";
import type { TCPConnection } from "./tcpip.ts";
import type { Bytes, Deliver, Link } from "./types.ts";

/** A new flow of a pod of the node. */
export type NewFlow = Flow | TCPConnection;

const ETH_HEADER = 14;
const FIN = 1, PSH = 8, URG = 32, CWR = 128;
const MORE_FRAGMENTS = 0x2000;
const MIN_MSS = 88; // TCP_MIN_MSS of Linux
// Addresses that are kept without a flow of theirs
const QUIET = 64;

let nextID = Math.random() * 65536 | 0; // of IP packets

// Writes the checksum of the TCP or UDP part of a frame, which starts at `at`.
function sealTransport(v: DataView, f: Uint8Array, at: number, end: number) {
  const field = at + (f[23] === TCP ? 16 : 6);
  v.setUint16(field, 0);
  let sum = (~checksum(f, at, end) & 0xffff) + f[23] + end - at;
  for (let i = 26; i < 34; i += 2) sum += v.getUint16(i);
  while (sum >>> 16) sum = (sum & 0xffff) + (sum >>> 16);
  v.setUint16(field, ~sum & 0xffff || (f[23] === UDP ? 0xffff : 0)); // 0 is "none" with UDP
}

/**
 * Hands the frame of a kernel, with a packet of any size and without its checksums, to out() as IP packets
 * for a wire: as TCP segments, or in fragments.
 * @param out a packet may be a view of the frame
 */
export function toWire(f: Bytes, mtu: number, out: (packet: Bytes) => void) {
  const v = new DataView(f.buffer, f.byteOffset, f.length), ip = (f[14] & 15) * 4, at = ETH_HEADER + ip;
  const end = ETH_HEADER + v.getUint16(16), proto = f[23];
  // what every piece starts with, and how much fits behind it
  const head = proto === TCP ? ip + (f[at + 12] >> 4) * 4 : ip;
  let room = mtu - head;
  if (proto === TCP && !(f[at + 13] & URG)) {
    // the other side may take less than the MTU allows: the size of the segments (net_tx in net.ts)
    const told = v.getUint16(at + 18);
    if (told) room = Math.min(room, Math.max(told, MIN_MSS));
    v.setUint16(at + 18, 0);
  }
  const small = end - ETH_HEADER - head <= room;
  if (small || proto !== TCP) {
    if (proto === TCP || proto === UDP) sealTransport(v, f, at, end);
    if (small) { out(f.subarray(ETH_HEADER, end)); return; }
    room &= ~7;
  }
  const from = ETH_HEADER + head, flags = f[at + 13], id = nextID++;
  for (let o = from; o < end; o += room) {
    const size = Math.min(room, end - o), last = o + size === end;
    const b = new Uint8Array(ETH_HEADER + head + size), w = new DataView(b.buffer);
    b.set(f.subarray(0, from));
    b.set(f.subarray(o, o + size), from);
    w.setUint16(16, head + size);
    if (proto === TCP) {
      w.setUint16(18, nextID++);
      w.setUint32(at + 4, v.getUint32(at + 4) + o - from);
      b[at + 13] = flags & ~((last ? 0 : FIN | PSH) | (o === from ? 0 : CWR));
      sealTransport(w, b, at, b.length);
    } else {
      w.setUint16(18, id);
      w.setUint16(20, (last ? 0 : MORE_FRAGMENTS) | (o - from) >> 3);
    }
    sealIP(w, b);
    out(b.subarray(ETH_HEADER));
  }
}

export interface RouterOptions {
  /** the address of this router */
  gateway: string;
  /** of the pods of the node: flannel takes 50 bytes of each packet */
  mtu?: number;
  /** takes an IP packet for the node */
  deliver: (packet: Bytes, mayDrop?: boolean) => void;
  /**
   * A new flow of the address `from` of the node (flow.ip, flow.port). The caller answers it later, as with
   * claimTCP and claimFlow of Network.
   */
  claim: (flow: NewFlow, proto: number, from: string) => void;
}

/** What podLinks (ctab/links.ts) uses of a Network is here too: flows, spares, recycle, defer. */
export class Router {
  declare gateway: string;
  declare claim: RouterOptions["claim"];
  declare deliver: Deliver;
  declare spares: ArrayBuffer[];
  declare nets: Map<number, Network>;
  /** how many flows the other side of a link has opened, to all addresses (Flows) */
  declare opened: WeakMap<Link, number>;
  declare nextSweep: number;
  /** the packets of the other pods */
  declare flows: { receive(frame: Bytes, link: Link): void; unlink(link: Link): void };
  /** Calls fn once what comes from the node now is through. */
  declare defer: (fn: () => void) => void;

  constructor({ gateway, mtu = 1450, deliver, claim }: RouterOptions) {
    this.gateway = gateway;
    this.claim = claim;
    this.deliver = (frame, mayDrop) => {
      toWire(frame, mtu, (packet) => deliver(packet, mayDrop));
      this.recycle(frame);
    };
    this.spares = [];
    this.nets = new Map(); // address of the node, a number -> Network
    this.opened = new WeakMap();
    this.nextSweep = 0;
    this.flows = {
      receive: (f, link) => { this.#sweep(); this.#net(new DataView(f.buffer, f.byteOffset, f.length).getUint32(30)).flows.receive(f, link); },
      unlink: (link) => { for (const net of this.nets.values()) net.flows.unlink(link); },
    };
    this.defer = (fn) => queueMicrotask(fn);
  }

  recycle(frame: Bytes) { Network.prototype.recycle.call(this, frame); }

  // An address where nothing happens anymore does not do it itself.
  #sweep() {
    const now = performance.now();
    if (now < this.nextSweep) return;
    this.nextSweep = now + SWEEP;
    for (const net of this.nets.values()) net.flows.sweep();
  }

  #net(address: number) {
    let net = this.nets.get(address);
    if (net) return net;
    if (this.nets.size >= QUIET) {
      for (const [a, n] of this.nets) if (!n.flows.flows.size && !n.connections.size) this.nets.delete(a);
    }
    const from = dotted(address);
    net = new Network({ ip: from, gateway: this.gateway, deliver: this.deliver });
    net.spares = this.spares;
    net.flows.opened = this.opened;
    net.claimTCP = (c) => { this.claim(c, TCP, from); return true; };
    net.claimFlow = (flow) => { this.claim(flow, flow.proto, from); return true; };
    this.nets.set(address, net);
    return net;
  }

  /** An IP packet of the node (a view: it is copied). */
  receive(packet: Uint8Array) {
    // the last fragment of a datagram may have a single byte of data
    if (packet.length < 21 || packet.length < 28 && !((packet[6] & 0x1f) << 8 | packet[7])) return;
    const f = Network.prototype.frame.call(this, ETH_HEADER + packet.length), v = new DataView(f.buffer);
    f.fill(0, 0, ETH_HEADER);
    f[12] = 8; // IPv4
    f.set(packet, ETH_HEADER);
    let from = v.getUint32(26);
    // An error may come from the node itself, about a packet to one of its pods: it is for the flow of that pod.
    // A later fragment of a large ping has data there.
    const at = ETH_HEADER + (f[14] & 15) * 4, first = !(v.getUint16(20) & 0x1fff);
    if (f[23] === ICMP && first && isError(f[at]) && f.length >= at + 28) from = v.getUint32(at + 24);
    this.#net(from).receive(f);
  }
}
