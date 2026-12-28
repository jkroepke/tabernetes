/** Smaller layers come as a whole: the index would take as long. */
export declare const PARTS_MIN: number;
/** Whether this browser can load a layer in parts: Chromium. */
export declare const partsSupported: (dir: any) => Promise<boolean>;
/**
 * Somebody waits for something else that comes over the link: the background of all loaders stops.
 * @param {object} store of layers.mjs, in OPFS
 * @returns {() => void} ends it
 */
export declare function linkBusy(store: object): () => void;
/** The numbers of the list "0,3-5,2" of the index service, or null if it is none. */
export declare function parseParts(text: any, parts: any): any[] | null;
/** The list of the numbers, with ranges where one follows the other. */
export declare function formatParts(list: any): string;
/**
 * Tells the index service which parts a pod read first, once its program is up. It does not when
 * the service knows it already, or does not want to know.
 * @param {{first: () => Promise<{used: number[], known: number[] | null}>}} blob of partBlob
 * @param {(list: string) => Promise<Response>} tell
 */
export declare function tellFirst(blob: {
    first: () => Promise<{
        used: number[];
        known: number[] | null;
    }>;
}, tell: (list: string) => Promise<Response>): Promise<void>;
/**
 * The reader of a layer. It resolves once a loader has the index: {index, blob} as the store
 * returns them for a layer that is there, or null when the layer has no index or came as a whole.
 * @param {object} store of layers.mjs, in OPFS
 * @param {string} digest
 * @param {{last: number, waiting: number}} [pace] of the pod, the same for all of its layers: when a
 *   program read a part for the first time, and how many reads wait for one. A program that waits for
 *   one layer reads nothing of the others, so a quiet layer alone does not say that it is up
 */
export declare function partBlob(store: object, digest: string, pace?: {
    last: number;
    waiting: number;
}): Promise<any>;
/**
 * The loader of the layers of an image.
 */
export declare class Loader {
    #private;
    store: object;
    get: (kind: "blobs" | "index", path: string, range?: string, signal?: AbortSignal) => Promise<Response>;
    layers: any[];
    asked: number;
    running: number;
    background: Set<any>;
    ahead: number;
    open: number;
    size: number;
    timer: number;
    wait: number;
    rate: number;
    at: {
        layer: any;
        part: number;
    } | null;
    others: number;
    link: BroadcastChannel;
    hashing: any;
    /**
     * @param {object} store of layers.mjs, in OPFS
     * @param {(kind: "blobs" | "index", path: string, range?: string, signal?: AbortSignal) => Promise<Response>} get asks the mirror
     */
    constructor(store: object, get: (kind: "blobs" | "index", path: string, range?: string, signal?: AbortSignal) => Promise<Response>);
    close(): void;
    /**
     * Loads a layer. It resolves when all of it is there (true), or with false when there is no index.
     * @param {string} digest of the blob
     * @param {Promise<string>} diffID the digest of the tar, from the config of the image
     */
    load(digest: string, diffID: Promise<string>): Promise<boolean>;
}
