/**
 * @param {Array<{name: string, mode?: number, data?: Uint8Array|string, link?: string, dir?: boolean,
 *   dev?: [number, number], uid?: number, gid?: number, mtime?: number}>} entries
 *   parents before children, names without a leading slash
 * @returns {Uint8Array}
 */
export declare function cpio(entries: Array<{
    name: string;
    mode?: number;
    data?: Uint8Array | string;
    link?: string;
    dir?: boolean;
    dev?: [number, number];
    uid?: number;
    gid?: number;
    mtime?: number;
}>): Uint8Array;
