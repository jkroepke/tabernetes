// The file systems of the host for the wasm kernel (net/9p/trans_wasm.c): the 9p server of
// v86 (lib/9p.js, with its FS and a storage like LayerStorage of web/src/rootfs.js) without
// virtio. A request is one call: the server reads the request and writes the answer in the
// memory of the kernel, and the data of a read goes from the storage straight into the pages
// of the page cache. A request whose answer needs a promise returns 0 and completes through
// the interrupt.
//
// No Node.js API in here.

const IRQ_9P = 2;
const ENOENT = 2, EIO = 5;

const num = (x) => (typeof x === "bigint" ? Number(x) : x >>> 0);

// What the 9p server of v86 knows as a chain of virtio buffers: the request (the message and
// the segments of a write) to read, and the answer (the header and the segments of a read)
// to write. Views are made per access: the memory can grow (the JIT of v86) while an answer
// is awaited.
class Chain {
  constructor(memory, readable, writable) {
    this.memory = memory;
    this.readable = readable; // [address, length] ...
    this.writable = writable;
    this.length_readable = 0;
    for (const s of readable) this.length_readable += s[1];
    this.ri = 0; this.ro = 0;
    this.wi = 0; this.wo = 0;
    this.length_written = 0;
    this.replied = false;
    this.cancelled = false;
  }

  get_next_blob(dest) {
    const u8 = new Uint8Array(this.memory.buffer);
    let at = 0, left = dest.length;
    while (left && this.ri < this.readable.length) {
      const [addr, len] = this.readable[this.ri];
      const n = Math.min(left, len - this.ro);
      dest.set(u8.subarray(addr + this.ro, addr + this.ro + n), at);
      at += n; left -= n; this.ro += n;
      if (this.ro === len) { this.ri++; this.ro = 0; }
    }
    return at;
  }

  set_next_blob(src) {
    if (this.cancelled) return 0;
    const u8 = new Uint8Array(this.memory.buffer);
    let at = 0, left = src.length;
    while (left && this.wi < this.writable.length) {
      const [addr, len] = this.writable[this.wi];
      const n = Math.min(left, len - this.wo);
      u8.set(src.subarray(at, at + n), addr + this.wo);
      at += n; left -= n; this.wo += n;
      if (this.wo === len) { this.wi++; this.wo = 0; }
    }
    this.length_written += at;
    return at;
  }

  get_write_views(skip, length) {
    if (this.cancelled) return null;
    const views = [];
    let i = this.wi, o = this.wo + skip;
    while (length) {
      if (i === this.writable.length) return null;
      const [addr, len] = this.writable[i];
      if (o >= len) { o -= len; i++; continue; }
      const n = Math.min(len - o, length);
      views.push(new Uint8Array(this.memory.buffer, addr + o, n));
      length -= n; o += n;
    }
    return views;
  }

  skip_written(length) {
    while (length && this.wi < this.writable.length) {
      const n = Math.min(length, this.writable[this.wi][1] - this.wo);
      this.wo += n; length -= n; this.length_written += n;
      if (this.wo === this.writable[this.wi][1]) { this.wi++; this.wo = 0; }
    }
  }
}

/**
 * @param {object} o
 * @param {Function} o.Virtio9p the 9p server of v86 (lib/9p.js)
 * @param {Record<string, object>} o.mounts tag -> FS of v86 (lib/filesystem.js)
 * @param {object} [o.stats] filled with the calls: {requests, later, ms, types: {id: count}}
 * @returns the device for `devices` of boot() (kernel.mjs)
 */
export function p9({ Virtio9p, mounts, stats }) {
  return ({ memory, raise }) => {
    const chans = []; // {server, pending: Map(tag -> chain), done: [tag]}
    const tags = Object.keys(mounts);
    if (stats) Object.assign(stats, { requests: 0, later: 0, ms: 0, types: {} });

    const open = (fs) => {
      // Virtio9p without its virtio device
      const server = Object.create(Virtio9p.prototype);
      Object.assign(server, {
        fs, bus: { send() {} }, VERSION: "9P2000.L", BLOCKSIZE: 8192, msize: 8192,
        replybuffer: new Uint8Array(16384), replybuffersize: 0, fids: [],
      });
      const chan = { server, pending: new Map(), done: [] };
      server.virtqueue = {
        push_reply(chain) {
          chain.replied = true;
          if (chain.later && !chain.cancelled) {
            chan.pending.delete(chain.tag);
            chan.done.push(chain.tag);
            raise(IRQ_9P);
          }
        },
        flush_replies() {},
      };
      return chan;
    };

    const fail = (chan, chain, tag, e) => {
      console.error("9p:", e);
      if (chain.replied || chain.cancelled) return;
      // Rlerror
      const m = new Uint8Array(11), v = new DataView(m.buffer);
      v.setUint32(0, 11, true); m[4] = 7; v.setUint16(5, tag, true); v.setUint32(7, EIO, true);
      chain.wi = chain.wo = 0;
      chain.set_next_blob(m);
      chan.server.virtqueue.push_reply(chain);
    };

    return {
      p9_open(ptr, len) {
        const tag = new TextDecoder().decode(new Uint8Array(memory.buffer, num(ptr), len));
        const at = tags.indexOf(tag);
        if (at < 0) return -ENOENT;
        chans[at] = open(mounts[tag]);
        return at;
      },
      p9_close(c) { chans[c] = null; },
      p9_request(c, tag, tc, tcLen, rc, rcLen, rcHdr, segs, nin, nout) {
        const chan = chans[c];
        if (!chan) return -EIO;
        const t0 = stats ? performance.now() : 0;
        const readable = [[num(tc), tcLen]], writable = [[num(rc), Math.min(rcLen, rcHdr)]];
        if (nin + nout) {
          const v = new DataView(memory.buffer, num(segs), (nin + nout) * 16);
          for (let i = 0; i < nin + nout; i++) {
            const s = [v.getUint32(i * 16, true) + v.getUint32(i * 16 + 4, true) * 0x100000000, v.getUint32(i * 16 + 8, true)];
            (i < nin ? writable : readable).push(s);
          }
        }
        const chain = new Chain(memory, readable, writable);
        chain.tag = tag;
        chan.server.ReceiveRequest(chain).catch((e) => fail(chan, chain, tag, e));
        if (stats) {
          const id = new Uint8Array(memory.buffer, num(tc) + 4, 1)[0];
          stats.requests++;
          stats.types[id] = (stats.types[id] || 0) + 1;
          stats.ms += performance.now() - t0;
        }
        if (chain.replied) return 1;
        chain.later = true;
        chan.pending.set(tag, chain);
        if (stats) { stats.later++; const id = new Uint8Array(memory.buffer, num(tc) + 4, 1)[0]; (stats.laterTypes ??= {})[id] = (stats.laterTypes[id] || 0) + 1; }
        return 0;
      },
      p9_done(c) {
        const chan = chans[c];
        return chan?.done.length ? chan.done.shift() : -1;
      },
      p9_cancel(c, tag) {
        const chan = chans[c], chain = chan?.pending.get(tag);
        if (chain) { chain.cancelled = true; chan.pending.delete(tag); }
      },
    };
  };
}
