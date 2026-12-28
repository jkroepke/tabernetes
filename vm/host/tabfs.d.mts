export declare const modes: {
    S_IFMT: number;
    S_IFDIR: number;
    S_IFREG: number;
    S_IFLNK: number;
};
/**
 * The name of a file, or the target of a link, as a string. For Linux it is bytes, and not always
 * UTF-8: a byte that is not part of any becomes a surrogate of its own, U+DC80 to U+DCFF (the
 * "surrogateescape" of Python), so two names stay two, and putName gives the bytes back.
 * @param {Uint8Array} b
 * @returns {string}
 */
export declare function nameOf(b: Uint8Array): string;
/**
 * The index of one layer of an image, made once (when the layer is pulled) and kept beside it.
 * The kernel merges the layers of a pod itself, with their whiteouts and opaque directories.
 * @param {Array} entries of the tar index of the layer (vm/api/layers.mjs):
 *   [name, type, perm, uid, gid, mtime, size, offset, link, capabilities in hex?]
 * @returns {Uint8Array}
 */
export declare function layerIndex(entries: any[]): Uint8Array;
/**
 * The index and the blob of files that are in memory: what the page puts into the root of a pod
 * beside the image (the pod as JSON, /etc/hosts, the volumes). It is the top layer of the mount.
 * @param {Map<string, object>|object} files path -> {mode, uid, gid, mtime, data?: Uint8Array|string, target?};
 *   a directory that has no entry, or one with implicit: true, has the attributes of the layers below;
 *   a file with {offset, size} instead of data is in a blob that the caller has (the one returned is empty then),
 *   one with {link: path} is one more name of the file of that path, which comes before it
 * @param {number} [size] bytes that statfs reports as the size of the file system (0: the memory)
 * @returns {{index: Uint8Array, blob: {data: Uint8Array}}}
 */
export declare function filesIndex(files: Map<string, object> | object, size?: number): {
    index: Uint8Array;
    blob: {
        data: Uint8Array;
    };
};
/**
 * The pages that a kernel wrote back, in the memory of the host: the store of a mount that brings
 * none. A store has
 *   put(ino, pgoff, page)      keeps a page (a view of the memory of the kernel: copy it)
 *   get(ino, pgoff, dest)      fills dest with a page that it has: true, else false
 *   cut(ino, from, blob, offset)   forgets the pages of an inode from page `from` on; blob and offset: where
 *                              the file had its data at the mount, for a store that keeps the layer of the mount too
 * and may have, for several pages of an inode that the kernel hands over at once (pgoffs and addrs
 * are arrays of the store's caller that it reuses, mem is the memory of the kernel):
 *   puts(ino, mem, addrs, pgoffs, n)
 *   gets(ino, mem, addrs, pgoffs, n, found)    found[i] = 1 for a page that it filled
 */
export declare function memoryStore(): {
    files: Map<any, any>;
    put(ino: any, pgoff: any, page: any): void;
    get(ino: any, pgoff: any, dest: any): boolean;
    cut(ino: any, from: any): void;
    /** the pages of an inode: calls each(pgoff, page) */
    pages(ino: any, each: any): void;
};
/**
 * @param {object} o
 * @param {Array<Array<{index: Uint8Array, blob: object}>>} o.mounts what `index=<n>` of a mount names: the
 *   layers, the top one first; more can be pushed while the kernel runs. A blob is {data: Uint8Array} or
 *   {readInto?(offset, dest): number, read(offset, length): Promise<Uint8Array>} (a layer of the image store).
 *   With has(offset, length), readInto is only for the bytes that it says yes to (a layer that is still
 *   on its way, ../api/parts.mjs).
 *   Instead of `index`, a layer may have {size, into(dest)}: the index is then read straight into the
 *   memory of the kernel (a file of the image store) and is never in the memory of the host.
 * @param {Array<object>} [o.stores] by the number of a mount: where its written pages go (see memoryStore)
 *   instead of the memory of the host. Needs a kernel with tabfs_put (`device.mountStores` says so
 *   once the kernel runs); an older one keeps all pages in memory.
 * @param {object} [o.stats] filled with {reads, later, bytes, stores, loads, drops, ms}
 * @param {(id: number, entries: Array) => void} [o.onExport] a mount with the option `export` hands over its
 *   tree at every sync of the guest (a persistent volume): entries of {path, ino, mode, uid, gid, mtime,
 *   size, target} in the order of a walk, the root ("") first, and for a file that came with a layer
 *   {from: its blob, offset, backed: the bytes that it still has of it}; `file(entry)` of the device reads one.
 *   When it returns a number, that is the errno with which the sync failed (syncfs)
 * @param {(id: number, errno: number) => void} [o.onExportFailed] the kernel could not hand over a tree: nothing
 *   of what was written since the last one is in it
 * @returns the device for `devices` of boot() (kernel.mjs); its property `store` has the written pages
 *   that are in memory, `changed` the inodes that were written or cut since the embedder last replaced the set
 */
export declare function tabfs({ mounts, stores, stats, onExport, onExportFailed }: {
    mounts: Array<Array<{
        index: Uint8Array;
        blob: object;
    }>>;
    stores?: Array<object>;
    stats?: object;
    onExport?: (id: number, entries: any[]) => void;
    onExportFailed?: (id: number, errno: number) => void;
}): {
    ({ memory, raise }: {
        memory: any;
        raise: any;
    }): {
        tabfs_index(id: any, layer: any, buf: any, len: any): any;
        tabfs_read(blob: any, lo: any, hi: any, segs: any, n: any, token: any): number;
        tabfs_done(statusPtr: any): any;
        tabfs_put(id: any, ino: any, pages: any, n: any): number;
        tabfs_get(id: any, ino: any, pages: any, n: any): number;
        tabfs_cut(id: any, ino: any, from: any, blob: any, lo: any, hi: any): number;
        tabfs_store(ino: any, pgoff: any, page: any): void;
        tabfs_stores(ino: any, pages: any, n: any): number;
        tabfs_load(ino: any, pgoff: any, page: any): 0 | 1;
        tabfs_drop(ino: any, from: any): void;
        tabfs_export_part(id: any, buf: any, len: any, n: any): number;
        tabfs_export(id: any, buf: any, len: any, n: any): number;
        tabfs_export_fail(id: any, err: any): void;
    };
    store: Map<any, any>;
    changed: Set<any>;
    mountStores: boolean;
    /**
     * The data of a file of an exported tree of a mount without a store of its own, as it was at the last
     * sync of the guest: what its layer has of it, and over that the pages that the guest wrote.
     * @param {{ino: number, blob: number, offset: number, backed: number, size: number}} e
     * @returns {Promise<Uint8Array>}
     */
    file: (e: {
        ino: number;
        blob: number;
        offset: number;
        backed: number;
        size: number;
    }) => Promise<Uint8Array>;
};
