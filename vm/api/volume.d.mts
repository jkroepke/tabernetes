/** Whether one of the two indexes can be read: false for a volume that was never saved. */
export declare const isSaved: (index: any) => boolean;
export type FileHandle = {
    read: (buffer: Uint8Array, options: {
        at: number;
    }) => number;
    write: (buffer: Uint8Array, options: {
        at: number;
    }) => number;
    truncate: (size: number) => void;
    getSize: () => number;
    flush: () => void;
    close: () => void;
};
/**
 * @typedef {object} FileHandle what a FileSystemSyncAccessHandle has
 * @property {(buffer: Uint8Array, options: {at: number}) => number} read
 * @property {(buffer: Uint8Array, options: {at: number}) => number} write
 * @property {(size: number) => void} truncate
 * @property {() => number} getSize
 * @property {() => void} flush
 * @property {() => void} close
 */
/**
 * Opens a volume.
 * @param {{data: FileHandle, index: [FileHandle, FileHandle]}} handles its files; empty ones are a new volume
 * @param {object} [o]
 * @param {(message: string) => void} [o.onWarn] the volume cannot be written (the storage is full)
 * @returns the volume:
 *   files     Map path -> entry for filesIndex(); the data of the files is in `blob`
 *   blob      the blob of that layer for tabfs
 *   store     where the kernel puts the pages that it writes back (a store of ../host/tabfs.mjs)
 *   commit(entries)   with the tree that the kernel hands over at a sync: writes the index. Returns
 *             false when nothing changed.
 *   close()   closes the handles
 *   stats     {slots, free, generation, commits, writes, reads}
 */
export declare function openVolume({ data, index }: {
    data: FileHandle;
    index: [FileHandle, FileHandle];
}, { onWarn }?: {
    onWarn?: (message: string) => void;
}): {
    files: Map<any, any>;
    blob: {
        /** bytes from `offset` of the blob, where a file of the index at the start has its pages */
        readInto(offset: any, dest: any): any;
        read(offset: any, length: any): Promise<Uint8Array<any>>;
    };
    store: {
        puts(ino: any, mem: any, addrs: any, pgoffs: any, n: any): void;
        gets(ino: any, mem: any, addrs: any, pgoffs: any, n: any, found: any): void;
        put(ino: any, pgoff: any, page: any): void;
        get(ino: any, pgoff: any, dest: any): boolean;
        cut(ino: any, from: any, layer: any, offset: any): void;
    };
    commit: (entries: any) => boolean;
    stats: {
        slots: number;
        free: number;
        generation: number;
        commits: number;
        writes: number;
        reads: number;
    };
    close(): void;
};
