// The tree that the layers of an image make: indexed tar files (wasmkernel/api/layers.mjs), applied in
// order with the whiteouts of the OCI image spec (.wh.<name> deletes, .wh..wh..opq empties a
// directory). tabfs merges the layers in the kernel; fs.test.mjs compares its result with this one.

const S_IFMT = 0o170000, S_IFDIR = 0o040000, S_IFREG = 0o100000, S_IFLNK = 0o120000, S_IFIFO = 0o010000;

function clean(p) {
  const parts = [];
  for (const x of p.split("/")) {
    if (!x || x === ".") continue;
    if (x === "..") parts.pop();
    else parts.push(x);
  }
  return parts.join("/");
}

// Tree is the file system while the layers are applied.
export class Tree {
  constructor() {
    this.files = new Map(); // path (no leading slash) -> entry
    this.layer = 0; // the layer being applied, for opaque directories
  }

  #parents(path) {
    let p = path;
    while ((p = p.slice(0, Math.max(p.lastIndexOf("/"), 0)))) {
      if (!this.files.has(p)) this.files.set(p, { mode: S_IFDIR | 0o755, uid: 0, gid: 0, mtime: 0 });
    }
  }

  #remove(path) {
    this.files.delete(path);
    const prefix = path + "/";
    for (const k of this.files.keys()) if (k.startsWith(prefix)) this.files.delete(k);
  }

  set(path, entry) {
    path = clean(path);
    if (!path) return;
    const old = this.files.get(path);
    // a directory over a directory keeps its contents
    if (old && !((old.mode & S_IFMT) === S_IFDIR && (entry.mode & S_IFMT) === S_IFDIR)) this.#remove(path);
    this.#parents(path);
    this.files.set(path, { ...entry, layer: this.layer });
  }

  // addLayer applies one layer: the entries of its index (layers.mjs), the
  // data of a file is at offset in the layer with the id.
  addLayer(id, entries) {
    const opaque = [];
    for (const [name, type, perm, uid, gid, mtime, size, offset, link] of entries) {
      const path = clean(name);
      const meta = { uid, gid, mtime };
      const base = path.slice(path.lastIndexOf("/") + 1);
      const dir = path.slice(0, Math.max(path.lastIndexOf("/"), 0));
      if (base === ".wh..wh..opq") { opaque.push(dir); continue; }
      if (base.startsWith(".wh.")) { this.#remove(clean(dir + "/" + base.slice(4))); continue; }
      switch (type) {
        case "0": case "\0": case "7":
          this.set(path, { ...meta, mode: S_IFREG | perm, size, key: `${id}:${offset}` });
          break;
        case "1": { // hard link: the data of the target
          const target = this.files.get(clean(link));
          if (target && (target.mode & S_IFMT) === S_IFREG) this.set(path, { ...target });
          break;
        }
        case "2":
          this.set(path, { ...meta, mode: S_IFLNK | 0o777, target: link });
          break;
        case "5":
          this.set(path, { ...meta, mode: S_IFDIR | perm });
          break;
        case "6":
          this.set(path, { ...meta, mode: S_IFIFO | perm });
          break;
        // character and block devices: devtmpfs provides /dev
      }
    }
    // An opaque directory hides what the lower layers had in it, but not
    // what this layer put there.
    for (const d of opaque) {
      const prefix = d ? d + "/" : "";
      for (const [k, v] of this.files) {
        if (k.startsWith(prefix) && v.layer !== this.layer) this.files.delete(k);
      }
    }
  }
}
