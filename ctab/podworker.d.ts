/**
 * runWorker makes this worker the one of a pod or a node, or a helper of one, as its first message says.
 * @param {object} o
 * @param {(chunks: AsyncIterable<Uint8Array>, write: (chunk: Uint8Array) => void) => Promise<void>} o.zstd unpacks the layers that are zstd
 * @param {typeof import("../ntab/nodenet.js")} o.node what a node has beside a pod
 */
export declare function runWorker(o: {
    zstd: (chunks: AsyncIterable<Uint8Array>, write: (chunk: Uint8Array) => void) => Promise<void>;
    node: typeof import("../ntab/nodenet.js");
}): void;
