/**
 * @param {object} o
 * @param {import("../vm/api/images.mjs").Images} o.images
 * @param {import("../vm/api/machine.mjs").Machine} o.machine
 * @param {(image: object) => Promise<{layers: object[]}>} o.open opens the layers of an image for the machine
 * @param {(path: string) => Promise<Blob | null>} o.file a file of the late layers of the node image
 * @param {() => Promise<{layers: object[]}>} o.late these layers, once all of them are there
 * @returns {(url: URL, options: {body?: Uint8Array}) => Promise<Response>}
 */
export declare function nodeImages({ images, machine, open, file, late }: {
    images: import("../vm/api/images.mjs").Images;
    machine: import("../vm/api/machine.mjs").Machine;
    open: (image: object) => Promise<{
        layers: object[];
    }>;
    file: (path: string) => Promise<Blob | null>;
    late: () => Promise<{
        layers: object[];
    }>;
}): (url: URL, options: {
    body?: Uint8Array;
}) => Promise<Response>;
