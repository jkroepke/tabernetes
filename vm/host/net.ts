// The network card of a pod (drivers/net/wasm_net.c of the kernel): its Ethernet frames go to
// the network in JavaScript (tcpip.ts), and what that sends waits here until the kernel takes it.
//
// No Node.js API in here.
import type { Bytes, DeviceContext, Pointer } from "./types.ts";
import { Network } from "./tcpip.ts";

const IRQ_NET = 3;
// Frames that wait for the kernel before a datagram is dropped (net.core.netdev_max_backlog):
// a pod that sends UDP faster than the other takes it. TCP is never dropped.
const BACKLOG = 1000;

// of the flags of net_tx: several segments of TCP, and how large they are in the upper 16 bits
const TSO = 2;
const URG = 32; // of TCP

const num = (x: Pointer) => (typeof x === "bigint" ? Number(x) : x >>> 0);

export interface NetStats { tx: number; txBytes: number; rx: number; rxBytes: number; dropped: number }

/**
 * @param o.ip address of the pod
 * @param o.gateway address of the other side
 * @param o.mtu of eth0 (default 1500; TCP segments of the kernel are as large as an
 *   IP packet with any MTU)
 * @param o.stats filled with {tx, txBytes, rx, rxBytes, dropped}
 * @returns the device for `devices` of boot() (kernel.ts); its `network` has the hooks and
 *   connect() for connections to the pod
 */
export function net(o: { ip: string; gateway: string; mtu?: number; mac?: string; stats?: Partial<NetStats> }) {
  const mtu = o.mtu ?? 1500;
  const mac = o.mac ? o.mac.split(":").map((x) => parseInt(x, 16)) : [0, 0x22, 0x15, ...[0, 0, 0].map(() => Math.random() * 256 | 0)];
  const queue: Bytes[] = []; // frames for the kernel
  let interrupt = () => {}, held = false;
  const stats = (o.stats ?? {}) as NetStats;
  Object.assign(stats, { tx: 0, txBytes: 0, rx: 0, rxBytes: 0, dropped: 0 });
  const network = new Network({
    ip: o.ip, gateway: o.gateway, mtu,
    deliver(frame, mayDrop) {
      if (mayDrop && queue.length >= BACKLOG) { stats.dropped++; return; }
      queue.push(frame);
      interrupt();
    },
  });
  network.podMAC.set(mac);

  const device = ({ memory, raise, defer }: DeviceContext) => {
    interrupt = () => raise(IRQ_NET);
    if (defer) network.defer = defer;
    const pieces = (segs: Pointer, n: number) => {
      const v = new DataView(memory.buffer, num(segs), n * 16), out: [number, number][] = [];
      for (let i = 0; i < n; i++) out.push([v.getUint32(i * 16, true) + v.getUint32(i * 16 + 4, true) * 0x100000000, v.getUint32(i * 16 + 8, true)]);
      return out;
    };
    return {
      net_open(macPtr: Pointer, mtuPtr: Pointer) {
        new Uint8Array(memory.buffer, num(macPtr), 6).set(mac);
        new DataView(memory.buffer).setUint32(num(mtuPtr), mtu, true);
        return 0;
      },
      // The kernel leaves the checksums and the segmentation to us: the network needs neither. But the kernel
      // that gets several segments of TCP in one packet must know how large they are, when it passes them on
      // to a network with a smaller MTU (the pods of a node). That stays in the urgent pointer, which means
      // nothing without the flag URG; wasm_net.c takes it out again.
      net_tx(segs: Pointer, n: number, flags: number, tcp: number) {
        const parts = pieces(segs, n), u8 = new Uint8Array(memory.buffer);
        let len = 0;
        for (const p of parts) len += p[1];
        // the network keeps the frame: a copy, which goes on to the worker of another pod
        const frame = network.frame(len);
        let at = 0;
        for (const [addr, l] of parts) { frame.set(u8.subarray(addr, addr + l), at); at += l; }
        if (flags & TSO && !(frame[tcp + 13] & URG)) {
          frame[tcp + 18] = flags >>> 24;
          frame[tcp + 19] = flags >>> 16;
        }
        stats.tx++;
        stats.txBytes += len;
        network.receive(frame);
        return 0;
      },
      net_rx_len() { return queue.length && !held ? queue[0].length : 0; },
      // n is 0 when the kernel has no memory for the frame: it stays in the queue, and the
      // kernel asks again a moment later.
      net_rx(segs: Pointer, n: number) {
        if (!n) {
          held = true;
          setTimeout(() => { held = false; interrupt(); }, 10);
          return 0;
        }
        const frame = queue.shift()!;
        const u8 = new Uint8Array(memory.buffer);
        let at = 0;
        for (const [addr, l] of pieces(segs, n)) { u8.set(frame.subarray(at, at + l), addr); at += l; }
        stats.rx++;
        stats.rxBytes += frame.length;
        network.recycle(frame);
        return frame.length;
      },
    };
  };
  device.network = network;
  return device;
}
