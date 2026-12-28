// The files of a volume (../api/volume.mjs) in memory, like the sync access handles of OPFS.
export class MemFile {
  bytes = new Uint8Array(1 << 16);
  size = 0;
  flushes = 0;
  limit = Infinity;

  read(buf, { at }) {
    const n = Math.max(0, Math.min(buf.length, this.size - at));
    buf.set(this.bytes.subarray(at, at + n));
    return n;
  }

  write(buf, { at }) {
    if (at + buf.length > this.limit) throw new Error("QuotaExceededError");
    if (at + buf.length > this.bytes.length) {
      const more = new Uint8Array(Math.max(this.bytes.length * 2, at + buf.length));
      more.set(this.bytes.subarray(0, this.size));
      this.bytes = more;
    }
    if (at > this.size) this.bytes.fill(0, this.size, at);
    this.bytes.set(buf, at);
    this.size = Math.max(this.size, at + buf.length);
    return buf.length;
  }

  truncate(size) {
    if (size > this.size) this.write(new Uint8Array(size - this.size), { at: this.size });
    this.size = size;
  }

  getSize() { return this.size; }
  flush() { this.flushes++; }
  close() {}

  clone() {
    const f = new MemFile();
    f.bytes = this.bytes.slice(0, this.size);
    f.size = this.size;
    return f;
  }
}

/** an empty volume */
export const handles = () => ({ data: new MemFile(), index: [new MemFile(), new MemFile()] });
/** what the disk has now, for another tab */
export const copy = (h) => ({ data: h.data.clone(), index: h.index.map((f) => f.clone()) });
