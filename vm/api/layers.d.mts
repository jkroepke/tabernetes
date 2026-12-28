export declare function imageFSCapacity(): Promise<number>;
export declare const useLock: (name: any, digest: any) => string;
export declare const unpackLock: (name: any, digest: any) => string;
export declare function removeLayer(store: any, dir: any, file: any): Promise<boolean>;
export declare function indexFile({ entries, size }: {
    entries: any;
    size: any;
}): Uint8Array<ArrayBuffer>;
export declare const indexBytes: (b: any) => {
    size: number;
    into: (dest: any) => any;
};
/**
 * Opens the unpacked tar of a layer for the kernel in this worker: a blob for a mount of tabfs.
 * @param {FileSystemFileHandle | Blob | Uint8Array} source
 * @returns {Promise<object>} {data} or {read(offset, length), readInto?(offset, dest)}
 */
export declare function openData(source: FileSystemFileHandle | Blob | Uint8Array): Promise<object>;
/**
 * Opens the index of a layer (indexFile): {size, into(dest)}, or null when it is not one, or not
 * the one of a tar of tarSize bytes. into reads the file straight into dest (the memory of the
 * kernel) through a read-only sync access handle, which closes with the worker; without such
 * handles the bytes are read once and kept.
 * An index of an older version is made again from the tar.
 * @param {FileSystemFileHandle | Blob | Uint8Array} source
 * @param {Blob | Uint8Array} tar
 * @param {() => Promise<boolean>} [whole] whether the tar has all of its data (default yes)
 */
export declare function openIndex(source: FileSystemFileHandle | Blob | Uint8Array, tar: Blob | Uint8Array, whole?: () => Promise<boolean>): Promise<{
    size: number;
    into: (dest: any) => any;
} | null>;
export declare class TarIndex {
    #private;
    data: boolean;
    pos: number;
    hdr: Uint8Array<ArrayBuffer>;
    hlen: number;
    skip: number;
    meta: {
        type: string;
        buf: Uint8Array<ArrayBuffer>;
        got: number;
    } | null;
    done: boolean;
    longName: string | null;
    longLink: string | null;
    ext: {};
    global: {};
    entries: any[];
    /**
     * @param {object} [o]
     * @param {boolean} [o.data] false: what comes is a tar without the data of its files
     */
    constructor({ data }?: {
        data?: boolean;
    });
    push(chunk: any): void;
}
export declare function batched(write: any, size?: number): {
    push: (chunk: any) => void;
    flush: () => void;
};
/**
 * A regular file of an unpacked layer.
 * @param {Blob} tar the data of the layer (files of the store)
 * @param {string} path as in the tar, without a slash in front
 * @returns {Promise<Blob | null>}
 */
export declare function layerFile(tar: Blob, path: string): Promise<Blob | null>;
/**
 * The image store: in OPFS if the browser has it, else in memory.
 * @param {object} [o]
 * @param {string} [o.directory] in OPFS; also the prefix of the Web Locks
 * @param {(chunks: AsyncIterable<Uint8Array>, write: (chunk: Uint8Array) => void) => Promise<void>} [o.zstd]
 *   unpacks a layer that is compressed with zstd, which no browser can. It may use the memory of a
 *   chunk again after write()
 */
export declare function openStore({ directory, zstd }?: {
    directory?: string;
    zstd?: (chunks: AsyncIterable<Uint8Array>, write: (chunk: Uint8Array) => void) => Promise<void>;
}): Promise<MemoryStore | OPFSStore>;
declare class OPFSStore {
    #private;
    dir: any;
    name: any;
    zstd: any;
    persistent: boolean;
    constructor(dir: any, name: any, zstd: any);
    files(digest: any): Promise<{
        data: any;
        index: any;
    }>;
    index(digest: any): Promise<{
        size: number;
        into: (dest: any) => any;
    } | null>;
    add(digest: any, fetch: any, verify: any, mediaType: any): Promise<void>;
    use(digest: any): Promise<void>;
    gc(): Promise<number>;
    makeRoom(): Promise<boolean>;
    layer(digest: any): Promise<object>;
}
declare class MemoryStore {
    zstd: any;
    tars: Map<any, any>;
    indexes: Map<any, any>;
    persistent: boolean;
    constructor(zstd: any);
    files(digest: any): Promise<{
        data: Blob;
        index: any;
    }>;
    index(digest: any): Promise<{
        size: number;
        into: (dest: any) => any;
    } | null>;
    use(): Promise<void>;
    gc(): Promise<number>;
    makeRoom(): Promise<boolean>;
    add(digest: any, fetch: any, verify: any, mediaType: any): Promise<void>;
    layer(digest: any): Promise<{
        data: any;
    }>;
}
export {};
