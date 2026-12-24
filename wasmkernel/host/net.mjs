// The network of the host for the wasm kernel (drivers/net/wasm_net.c): the Ethernet frames
// of the kernel go to a network adapter of v86 (fetch_network.js: TCP ends in JavaScript,
// HTTP goes out through fetch()), and what the adapter sends waits here until the kernel
// takes it. The adapter keeps its hooks (claim_tcp, dns_resolver, arp_subnet, connect).
//
// No Node.js API in here.

const IRQ_NET = 3;
const NEEDS_CSUM = 1, TSO = 2;

const num = (x) => (typeof x === "bigint" ? Number(x) : x >>> 0);

// what v86 calls a bus, for one adapter
class Bus {
  // one bus for both ends: v86 has a pair of connectors
  constructor() { this.listeners = new Map(); this.pair = this; }
  register(name, fn, ctx) { (this.listeners.get(name) ?? this.listeners.set(name, []).get(name)).push(fn.bind(ctx)); }
  send(name, value) { for (const fn of this.listeners.get(name) ?? []) fn(value); }
}

// The internet checksum of frame[start..], stored at start + offset, where the kernel put
// the sum of the pseudo header (CHECKSUM_PARTIAL).
function checksum(frame, start, offset) {
  if (start + offset + 2 > frame.length) return;
  let sum = 0;
  const end = start + ((frame.length - start) & ~1);
  for (let i = start; i < end; i += 2) sum += frame[i] << 8 | frame[i + 1];
  if (end < frame.length) sum += frame[end] << 8;
  while (sum >>> 16) sum = (sum & 0xffff) + (sum >>> 16);
  sum = ~sum & 0xffff;
  frame[start + offset] = sum >> 8;
  frame[start + offset + 1] = sum;
}

/**
 * @param {object} o
 * @param {(bus: Bus, config: object) => object} o.adapter makes the adapter, for example
 *   (bus, config) => new FetchNetworkAdapter(bus, config)
 * @param {string} o.ip address of the VM
 * @param {string} o.gateway address of the adapter
 * @param {number} [o.mtu] of the adapter and of eth0 (default 1500; TCP segments of the kernel
 *   are as large as an IP packet with any MTU)
 * @param {string} [o.mac]
 * @param {object} [o.stats] filled with {tx, txBytes, rx, rxBytes}
 * @returns the device for `devices` of boot() (kernel.mjs); its `adapter` is the adapter
 */
export function net(o) {
  const bus = new Bus();
  const mtu = o.mtu ?? 1500;
  const mac = o.mac ?? ["00", "22", "15", ...[0, 0, 0].map(() => (Math.random() * 256 | 0).toString(16).padStart(2, "0"))].join(":");
  const adapter = o.adapter(bus, { vm_ip: o.ip, router_ip: o.gateway, mtu, id: 0 });
  const queue = []; // frames for the kernel
  const stats = o.stats;
  if (stats) Object.assign(stats, { tx: 0, txBytes: 0, rx: 0, rxBytes: 0 });

  const device = ({ memory, raise }) => {
    bus.register("net0-receive", (frame) => {
      queue.push(frame);
      raise(IRQ_NET);
    });
    const pieces = (segs, n) => {
      const v = new DataView(memory.buffer, num(segs), n * 16), out = [];
      for (let i = 0; i < n; i++) out.push([v.getUint32(i * 16, true) + v.getUint32(i * 16 + 4, true) * 0x100000000, v.getUint32(i * 16 + 8, true)]);
      return out;
    };
    return {
      net_open(macPtr, mtuPtr) {
        new Uint8Array(memory.buffer, num(macPtr), 6).set(mac.split(":").map((x) => parseInt(x, 16)));
        new DataView(memory.buffer).setUint32(num(mtuPtr), mtu, true);
        bus.send("net0-mac", mac);
        return 0;
      },
      net_tx(segs, n, flags, csumStart, csumOffset) {
        const parts = pieces(segs, n), u8 = new Uint8Array(memory.buffer);
        let len = 0;
        for (const p of parts) len += p[1];
        // the adapter keeps data of the frame: a copy
        const frame = new Uint8Array(len);
        let at = 0;
        for (const [addr, l] of parts) { frame.set(u8.subarray(addr, addr + l), at); at += l; }
        // The adapter reads no checksum of TCP; it only matters where a frame is passed on.
        if ((flags & NEEDS_CSUM) && !(flags & TSO)) checksum(frame, csumStart, csumOffset);
        if (stats) { stats.tx++; stats.txBytes += len; }
        bus.send("net0-send", frame);
        return 0;
      },
      net_rx_len() { return queue.length ? queue[0].length : 0; },
      net_rx(segs, n) {
        const frame = queue.shift();
        if (!frame || !n) return 0;
        const u8 = new Uint8Array(memory.buffer);
        let at = 0;
        for (const [addr, l] of pieces(segs, n)) { u8.set(frame.subarray(at, at + l), addr); at += l; }
        if (stats) { stats.rx++; stats.rxBytes += frame.length; }
        return frame.length;
      },
    };
  };
  device.adapter = adapter;
  device.bus = bus;
  return device;
}
