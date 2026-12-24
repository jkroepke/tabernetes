// Block devices of the host for the wasm kernel (drivers/block/wasm_blk.c): /dev/wblk0 and so
// on are files of the host. A request is one call with the addresses of the pages; a device
// that reads synchronously (a read-only sync access handle of OPFS, memory) answers in it,
// a promise completes through the interrupt.
//
// No Node.js API in here.

const IRQ_BLK = 4;
const EIO = 5, ENODEV = 19;
const num = (x) => (typeof x === "bigint" ? Number(x) : x >>> 0);

/**
 * @param {Array<{size: number, readOnly?: boolean,
 *   read(offset: number, dest: Uint8Array): number|Promise<number>,
 *   write?(offset: number, src: Uint8Array): number|Promise<number>}>} devices
 *   read fills dest (a view of the memory of the kernel, or with a promise a buffer of its own)
 * @param {object} [stats] filled with {requests, later, bytes, ms}
 * @returns the device for `devices` of boot() (kernel.mjs)
 */
export function blk(devices, stats) {
  if (stats) Object.assign(stats, { requests: 0, later: 0, bytes: 0, ms: 0 });
  return ({ memory, raise }) => {
    const done = []; // [token, errno]
    const finish = (token, errno) => { done.push([token, errno]); raise(IRQ_BLK); };
    return {
      blk_open(index, flagsPtr) {
        const d = devices[index];
        if (!d) return -ENODEV;
        new DataView(memory.buffer).setUint32(num(flagsPtr), d.readOnly || !d.write ? 1 : 0, true);
        return Math.floor(d.size / 512);
      },
      blk_rw(index, write, sector, segs, n, token) {
        const d = devices[index];
        if (!d || (write && !d.write)) return -EIO;
        const t0 = stats ? performance.now() : 0;
        const v = new DataView(memory.buffer, num(segs), n * 16);
        let offset = (sector >>> 0) * 512, waits = null;
        for (let i = 0; i < n; i++) {
          const addr = v.getUint32(i * 16, true) + v.getUint32(i * 16 + 4, true) * 0x100000000, len = v.getUint32(i * 16 + 8, true);
          const at = offset;
          offset += len;
          if (write) {
            // the pages may change when the call has returned: a copy for a device that waits
            const r = d.write(at, new Uint8Array(memory.buffer, addr, len));
            if (r instanceof Promise) (waits ??= []).push(r);
            continue;
          }
          const r = d.read(at, new Uint8Array(memory.buffer, addr, len));
          // a device that waits fills a buffer of its own: the memory can grow meanwhile
          if (r instanceof Promise) (waits ??= []).push(r.then((data) => { if (data instanceof Uint8Array) new Uint8Array(memory.buffer, addr, len).set(data.subarray(0, len)); }));
        }
        if (stats) { stats.requests++; stats.bytes += offset - (sector >>> 0) * 512; stats.ms += performance.now() - t0; }
        if (!waits) return 1;
        if (stats) stats.later++;
        Promise.all(waits).then(() => finish(token, 0), (e) => { console.error("blk:", e); finish(token, EIO); });
        return 0;
      },
      blk_done(statusPtr) {
        const d = done.shift();
        if (!d) return -1;
        new DataView(memory.buffer).setInt32(num(statusPtr), d[1], true);
        return d[0];
      },
    };
  };
}
