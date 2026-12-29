// The ways between the pods of the browsers, and between them and a real node.
//
// Two ends of a way are a pod (vm.ts) or a node of join (vmnode.ts). Their workers exchange IP
// packets over a MessagePort (podLinks, in the worker), and the kubelet side introduces them to each other
// when the first packet goes from one to the other (peer).
import { ICMP, TCP, UDP, isError, number } from "../vm/host/flows.ts";
import { SPARE } from "../vm/host/tcpip.ts";
import type { Bytes, PacketNetwork, Send } from "./types.ts";

/** A pod or a node, for the others. */
export interface Peer {
  ended: boolean;
  /** its addresses and networks, from Go: the others take no packet from it with another one */
  from?: string[];
  link(other: Peer, port: MessagePort): void;
  unlink(other: Peer): void;
  forward(id: number, ip: string, port: number, other: Peer): void;
  answer(id: number): void;
  refuse(id: number, noHost?: boolean): void;
  outside(id: number): void;
  drop(id: number): void;
  leave(): void;
}
export interface NodePeer extends Peer {
  ondial: ((id: number, proto: string, from: string, ip: string, port: number, via: string) => void) | null;
  close(): void;
}

// peer is a pod or a node for the others. send(message, transfer) goes to its worker, which
// asks about each flow with an id and gets one of the answers here.
export function peer(send: Send): Peer {
  // A MessageChannel from worker to worker, made when the first packet goes there.
  const links = new Map(); // the other peer -> number of the link
  let last = 0;
  const me: Peer = {
    ended: false,
    link(other, port) {
      links.set(other, ++last);
      send({ type: "link", link: last, port, from: other.from }, [port]);
    },
    unlink(other) {
      const link = links.get(other);
      if (links.delete(other)) send({ type: "unlink", link });
    },
    // forward: what the pod opened goes to port of another peer, or of the pod itself, with
    // the address ip.
    forward(id, ip, port, other) {
      if (other.ended) { me.refuse(id); return; }
      if (other !== me && !links.has(other)) {
        const { port1, port2 } = new MessageChannel();
        me.link(other, port1);
        other.link(me, port2);
      }
      send({ type: "forward", id, ip, port, link: links.get(other) || 0 });
    },
    // answer: the gateway answers the ping in place of the host.
    answer(id) { send({ type: "answer", id }); },
    // refuse resets it, as a host where nothing listens (an ICMP error for
    // UDP); noHost: as a router that finds no such host.
    refuse(id, noHost) { send({ type: "refuse", id, noHost: !!noHost }); },
    // outside: it goes to the gateway of the page (gateway.ts)
    outside(id) { send({ type: "outside", id }); },
    // drop forgets it without an answer, as a NetworkPolicy drops the
    // packet; the pod may send the SYN again.
    drop(id) { send({ type: "drop", id }); },
    // leave ends its links with it.
    leave() {
      me.ended = true;
      for (const other of links.keys()) other.unlink(me);
      links.clear();
    },
  };
  return me;
}

// nodePeer is a real node, whose worker has the other end of port (uplink in podworker.ts).
// ondial(id, proto, from, ip, port, via) gets the flows that it asks about: from is the
// address of the pod, or of the node.
export function nodePeer(port: MessagePort) {
  const me = peer((m, transfer = []) => port.postMessage(m, transfer)) as NodePeer;
  me.ondial = null;
  me.close = () => { me.leave(); port.close(); };
  port.onmessage = ({ data: m }) => me.ondial?.(m.id, m.proto, m.from, m.ip, m.port, m.via);
  return me;
}

type Range = [first: number, last: number];
/** The addresses of a Peer (from) for sentBy. */
export const ranges = (from: string[]) => from.map((s): Range => {
  const [ip, bits = "32"] = s.split("/"), size = 2 ** (32 - Number(bits)), first = Math.floor(number(ip) / size) * size;
  return [first, first + size - 1];
});
const within = (ip: number, r: Range[]) => r.some(([first, last]) => ip >= first && ip <= last);

// sentBy tells whether a frame has a whole packet from one of these addresses. The other end of a way may be the browser of
// somebody else, and the NetworkPolicies trust the address. An ICMP error may come from a router on the way: then
// the packet in it went to one of them.
export function sentBy(f: Uint8Array, may: Range[]) {
  if (f.length < 42 || f[14] >> 4 !== 4) return false;
  const v = new DataView(f.buffer, f.byteOffset, f.length), at = 14 + (f[14] & 15) * 4, end = 14 + v.getUint16(16), proto = f[23];
  if (at < 34 || end > f.length || end < at + (proto === TCP ? 20 : 8) || v.getUint16(20) & 0x3fff) return false;
  if (proto === ICMP && isError(f[at])) return end >= at + 28 && within(v.getUint32(at + 24), may);
  return (proto === TCP || proto === UDP || proto === ICMP) && within(v.getUint32(26), may);
}

// podLinks are the ways of one worker. network() is its Network (or Router, of a node), or
// nothing yet. A port carries IP packets of the two kernels (vm/host/flows.ts).
//
// A message costs both threads some 40 us, more than the kernel needs for a
// packet of 64 KiB. So a kernel in a large transfer sends the packets of a
// run (until it gives the thread away: defer) in one message, or every
// LINK_BATCH bytes. A large transfer: the run before sent and got more than
// LINK_BULK bytes, and it goes on while a run moves more than LINK_SMALL.
// Every other packet goes at once: a request or its answer that waits for
// the end of the run costs 10 % of the time of a small request, because
// the two kernels then work one after the other.
// A message is {f: buffers of the frames, n: their lengths, s: spare
// buffers}: the buffer of a large frame is used again (tcpip.ts, frame),
// so the side that got more of them than it sent hands them back.
const LINK_BATCH = 256 << 10, LINK_SPARES = 64, LINK_BULK = 96 << 10, LINK_SMALL = 16 << 10;
// short: the runs of this network are short, so all packets of a run go in one message
// (web/src/nodepods.ts).
export function podLinks(network: () => PacketNetwork | null | undefined, short = false) {
  const links = new Map(); // number (peer) -> {port, send}
  return {
    // add opens the way with the number n to the worker at the other end of port. from: the addresses of that side.
    add(n: number, port: MessagePort, from?: string[]) {
      const may = from && ranges(from);
      let f: ArrayBuffer[] = [], sizes: number[] = [], size = 0, owed = 0;
      // The bytes that this run of the kernel sent and got, whether its end is asked for, and
      // whether the run before was part of a large transfer.
      let run = 0, got = 0, asked = false, busy = short;
      const flush = () => {
        if (!f.length) return;
        const net = network()!, s = owed > 0 ? net.spares.splice(-owed) : [];
        owed -= s.length;
        const m = { f, n: sizes, s };
        f = [];
        sizes = [];
        size = 0;
        port.postMessage(m, s.length ? m.f.concat(s) : m.f);
      };
      const endRun = () => {
        busy = short || run + got > (busy ? LINK_SMALL : LINK_BULK);
        run = got = 0;
        asked = false;
        flush();
      };
      const send = (frame: Bytes) => {
        if (!asked) { asked = true; network()!.defer(endRun); }
        if (frame.buffer.byteLength === SPARE && owed > -LINK_SPARES) owed--;
        f.push(frame.buffer);
        sizes.push(frame.length);
        size += frame.length;
        run += frame.length;
        if (!busy || size >= LINK_BATCH) flush();
      };
      port.onmessage = ({ data: m }) => {
        const net = network();
        if (!net) return;
        owed = Math.min(owed + m.s.length, LINK_SPARES);
        for (const b of m.s) net.recycle(new Uint8Array(b));
        for (let i = 0; i < m.f.length; i++) {
          if (m.f[i].byteLength === SPARE && owed < LINK_SPARES) owed++;
          got += m.n[i];
          const f = new Uint8Array(m.f[i], 0, m.n[i]);
          if (!may || sentBy(f, may)) net.flows.receive(f, send as (frame: Uint8Array) => void);
        }
      };
      links.set(n, { port, send });
    },
    // remove: the other side is gone.
    remove(n: number) {
      const l = links.get(n);
      if (!l) return;
      links.delete(n);
      l.port.close();
      network()?.flows.unlink(l.send);
    },
    // sender returns the function that takes frames for the way n, or null: the pod itself.
    sender: (n: number) => links.get(n)?.send ?? null,
  };
}
