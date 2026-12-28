// An initramfs (cpio, "newc") from a list of files: what the kernel unpacks into its root.

const enc = new TextEncoder();
const S_IFDIR = 0o040000, S_IFREG = 0o100000, S_IFLNK = 0o120000, S_IFCHR = 0o020000;

/** A file of the initramfs. */
export interface CpioEntry {
  name: string;
  mode?: number;
  data?: Uint8Array | string;
  link?: string;
  dir?: boolean;
  dev?: [number, number];
  uid?: number;
  gid?: number;
  mtime?: number;
}

/**
 * @param entries
 *   parents before children, names without a leading slash
 */
export function cpio(entries: CpioEntry[]) {
  const parts: Uint8Array[] = [];
  let size = 0, ino = 1;
  const push = (bytes: Uint8Array) => { parts.push(bytes); size += bytes.length; };
  const pad = () => { if (size & 3) push(new Uint8Array(4 - (size & 3))); };
  const hex = (n: number) => (n >>> 0).toString(16).padStart(8, "0");
  const entry = (name: string, mode: number, data: Uint8Array, e: Partial<CpioEntry> = {}) => {
    const n = enc.encode(name + "\0");
    push(enc.encode("070701" + hex(ino++) + hex(mode) + hex(e.uid ?? 0) + hex(e.gid ?? 0) + hex(1) + hex(e.mtime ?? 0) +
      hex(data.length) + hex(0) + hex(0) + hex(e.dev?.[0] ?? 0) + hex(e.dev?.[1] ?? 0) + hex(n.length) + hex(0)));
    push(n); pad();
    push(data); pad();
  };
  for (const e of entries) {
    if (e.dir) entry(e.name, S_IFDIR | (e.mode ?? 0o755), new Uint8Array(0), e);
    else if (e.link !== undefined) entry(e.name, S_IFLNK | 0o777, enc.encode(e.link), e);
    else if (e.dev) entry(e.name, S_IFCHR | (e.mode ?? 0o600), new Uint8Array(0), e);
    else entry(e.name, S_IFREG | (e.mode ?? 0o644), typeof e.data === "string" ? enc.encode(e.data) : e.data!, e);
  }
  entry("TRAILER!!!", 0, new Uint8Array(0));
  const out = new Uint8Array((size + 511) & ~511);
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}
