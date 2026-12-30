// AES-GCM for the kernel of a machine (drivers/crypto/wasm_gcm.c): long messages, such as the records of
// kernel TLS, go to Web Crypto, which has the AES instructions of the computer and a thread of its own.
//
// No Node.js API in here.
import type { DeviceContext, Pointer } from "./types.ts";

const IRQ_GCM = 7;
const ENOKEY = 126, EBADMSG = 74, EINVAL = 22, ENODEV = 19, EIO = 5;
const IV = 12;

const num = (x: Pointer) => (typeof x === "bigint" ? Number(x) : x >>> 0);

export interface GcmStats { requests: number; decrypted: number; bytes: number }
interface Key { ready: Promise<CryptoKey>; key?: CryptoKey; failed?: boolean }

/**
 * @param stats filled with {requests, decrypted, bytes}
 * @returns the device for `devices` of boot() (kernel.ts)
 */
export function gcm(stats: Partial<GcmStats> = {}) {
  const count = Object.assign(stats, { requests: 0, decrypted: 0, bytes: 0 });
  return ({ memory, raise }: DeviceContext) => {
    const subtle: SubtleCrypto | undefined = globalThis.crypto?.subtle; // only in a secure context
    const keys = new Map<number, Key>(), done: [Pointer, number][] = [];
    let last = 0, scratch = new Uint8Array(1 << 14);
    // (a copy: Web Crypto takes no memory that several threads share)
    const copy = (at: Pointer, len: number) => new Uint8Array(new Uint8Array(memory.buffer, num(at), len));
    return {
      gcm_open: () => (subtle ? 0 : -ENODEV),
      gcm_key(at: Pointer, len: number) {
        if (!subtle) return -ENODEV;
        const known: Key = { ready: subtle.importKey("raw", copy(at, len), "AES-GCM", false, ["encrypt", "decrypt"]) };
        known.ready.then((key) => { known.key = key; }, () => { known.failed = true; });
        keys.set(++last, known);
        return last;
      },
      gcm_free(key: number) { keys.delete(key); },
      gcm_crypt(req: Pointer, id: number, encrypt: number, segs: Pointer, nsrc: number, ndst: number, iv: Pointer, aad: Pointer, assoclen: number, authsize: number) {
        const known = keys.get(id);
        if (!known || known.failed) return -EINVAL; // then the kernel does it
        const u8 = new Uint8Array(memory.buffer), v = new DataView(memory.buffer, num(segs), (nsrc + ndst) * 16), parts: [number, number][] = [];
        for (let i = 0; i < nsrc + ndst; i++) parts.push([v.getUint32(i * 16, true) + v.getUint32(i * 16 + 4, true) * 0x100000000, v.getUint32(i * 16 + 8, true)]);
        const to = parts.splice(nsrc);
        let len = 0, at = 0;
        for (const p of parts) len += p[1];
        if (scratch.length < len) scratch = new Uint8Array(len);
        for (const [addr, l] of parts) { scratch.set(u8.subarray(addr, addr + l), at); at += l; }
        const how = { name: "AES-GCM", iv: copy(iv, IV), additionalData: copy(aad, assoclen), tagLength: authsize * 8 };
        const start = (key: CryptoKey, data: Uint8Array<ArrayBuffer>) => (encrypt ? subtle!.encrypt(how, key, data) : subtle!.decrypt(how, key, data));
        const finish = (err: number) => { done.push([req, err]); raise(IRQ_GCM); };
        count.requests++;
        if (!encrypt) count.decrypted++;
        count.bytes += len;
        // Web Crypto has read the message when the call returns. Only a new key is not there yet.
        const data = scratch.subarray(0, len);
        (known.key ? start(known.key, data) : ((later) => known.ready.then((key) => start(key, later)))(data.slice())).then((out) => {
          const from = new Uint8Array(out), mem = new Uint8Array(memory.buffer);
          let i = 0;
          for (const [addr, l] of to) { mem.set(from.subarray(i, i + l), addr); i += l; }
          finish(0);
        }, () => finish(!known.key ? -ENOKEY : encrypt ? -EIO : -EBADMSG));
        return 0;
      },
      // the next request that is done: its address, and its error
      gcm_done(err: Pointer) {
        const next = done.shift();
        if (!next) return 0n;
        new DataView(memory.buffer).setInt32(num(err), next[1], true);
        return BigInt(next[0]);
      },
    };
  };
}
