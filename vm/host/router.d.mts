/**
 * Hands the frame of a kernel, with a packet of any size and without its checksums, to out() as IP packets
 * for a wire: as TCP segments, or in fragments.
 * @param {Uint8Array} f
 * @param {number} mtu
 * @param {(packet: Uint8Array) => void} out a packet may be a view of the frame
 */
export declare function toWire(f: Uint8Array, mtu: number, out: (packet: Uint8Array) => void): void;
/** What podLinks (ctab/links.js) uses of a Network is here too: flows, spares, recycle, defer. */
export declare class Router {
    #private;
    gateway: string;
    claim: (flow: object, proto: number, from: string) => void;
    deliver: (frame: any, mayDrop: any) => void;
    /** @type {ArrayBuffer[]} */
    spares: ArrayBuffer[];
    nets: Map<any, any>;
    /** the packets of the other pods */
    flows: {
        /** @param {Uint8Array} f @param {(frame: Uint8Array) => void} link */
        receive: (f: Uint8Array, link: (frame: Uint8Array) => void) => any;
        unlink: (link: any) => void;
    };
    /** Calls fn once what comes from the node now is through. @type {(fn: () => void) => void} */
    defer: (fn: () => void) => void;
    /**
     * @param {object} o
     * @param {string} o.gateway the address of this router
     * @param {number} [o.mtu] of the pods of the node: flannel takes 50 bytes of each packet
     * @param {(packet: Uint8Array, mayDrop?: boolean) => void} o.deliver takes an IP packet for the node
     * @param {(flow: object, proto: number, from: string) => void} o.claim a new flow of the address
     *   `from` of the node (flow.ip, flow.port). The caller answers it later, as with claimTCP and
     *   claimFlow of Network.
     */
    constructor({ gateway, mtu, deliver, claim }: {
        gateway: string;
        mtu?: number;
        deliver: (packet: Uint8Array, mayDrop?: boolean) => void;
        claim: (flow: object, proto: number, from: string) => void;
    });
    recycle(frame: any): void;
    /** An IP packet of the node (a view: it is copied). */
    receive(packet: any): void;
}
