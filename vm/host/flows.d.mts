export declare const ICMP = 1, TCP = 6, UDP = 17;
export declare const HOST = 1, PORT = 3;
/** @param {number} ip @returns {string} */
export declare const dotted: (ip: number) => string;
/** @param {string} s @returns {number} */
export declare const number: (s: string) => number;
export declare function checksum(b: any, from: any, to: any): number;
/** Writes the checksum of the IP header of a frame. */
export declare function sealIP(v: any, b: any): void;
/** The packets between a port of the pod and one of another address. */
declare class Flow {
    #private;
    flows: Flows;
    proto: number;
    podPort: number;
    address: number;
    port: number;
    key: string;
    peer: number;
    peerPort: number;
    link: any;
    source: number;
    sourcePort: number;
    peerKey: string;
    pending: boolean;
    stale: boolean;
    held: any[];
    heldSize: number;
    started: number;
    used: number;
    answered: boolean;
    closed: number;
    nextIn: any;
    nextOut: any;
    /**
     * @param {Flows} flows
     * @param {number} proto
     * @param {number} podPort
     * @param {number} ip the other side, as the pod sees it (`port` too)
     * @param {number} port
     */
    constructor(flows: Flows, proto: number, podPort: number, ip: number, port: number);
    /** the address that the pod sent to */
    get ip(): string;
    /** "ip:port" of the endpoint, when the page is asked again (Flows.recheck) */
    get via(): string;
    get expired(): boolean;
    hold(f: any): void;
    /**
     * The packets of this flow go to a port of another pod.
     * @param {string} ip
     * @param {number} port
     * @param {((frame: Uint8Array) => void) | null} link to that pod; null: it is this one
     */
    forward(ip: string, port: number, link: ((frame: Uint8Array) => void) | null): void;
    renew(f: any): void;
    /** Refuses the flow: the pod gets an ICMP message, or a RST on TCP. */
    reset(code?: number): void;
    /** No answer: the next packet of the pod asks the page again. */
    drop(): void;
    /** The gateway answers a ping in place of a host that takes no packets (Network.pong). */
    accept(): void;
    send(f: any): void;
    receive(f: any, v: any, at: any): void;
}
/** The flows between one pod and the others. */
export declare class Flows {
    #private;
    net: import("./tcpip.mjs").Network;
    flows: Map<any, any>;
    peers: Map<any, any>;
    nextSweep: number;
    address: number;
    gateway: number;
    /** @param {import("./tcpip.mjs").Network} net of the pod */
    constructor(net: import("./tcpip.mjs").Network);
    /** The pod behind a link is gone. Its connections end, as when its kernel closed them. */
    unlink(link: any): void;
    /**
     * Endpoints of Services changed: the next packet of a flow through a Service asks the page
     * again (with `via`, so that an endpoint that is still there stays). kube-proxy deletes the
     * conntrack entries of UDP flows to an endpoint that is gone; TCP connections stay.
     */
    recheck(): void;
    /** the flow of a packet of the pod (ip is a number), or undefined */
    find(proto: any, podPort: any, ip: any, port: any): any;
    /**
     * A new flow of the pod: the page decides, and the frame waits for it.
     * @returns {Flow}
     */
    open(proto: any, podPort: any, ip: any, port: any, frame: any): Flow;
    /** the page has decided where the packets of a flow go */
    bind(flow: any, peer: any, peerPort: any, link: any): void;
    /** whether a port of another address talks to that port of the pod */
    taken(proto: any, podPort: any, ip: any, port: any): boolean;
    forget(flow: any): void;
    transmit(link: any, f: any): void;
    deliver(f: any, mayDrop: any): void;
    /**
     * A frame that came over a link.
     * @param {Uint8Array} f in a buffer of its own
     * @param {((frame: Uint8Array) => void) | null} link for the answers
     */
    receive(f: Uint8Array, link: ((frame: Uint8Array) => void) | null): void;
    /** An ICMP error of the pod (a closed UDP port) goes to who sent the packet. True: it was one. */
    sendError(f: any, v: any, at: any): boolean;
}
/** whether an ICMP message is about another packet */
export declare const isError: (type: any) => boolean;
export {};
