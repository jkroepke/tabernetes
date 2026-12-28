import { Flows } from "./flows.mjs";
export declare const SPARE = 65600;
declare class SendBuffer {
    buffer: Uint8Array<ArrayBuffer>;
    tail: number;
    length: number;
    constructor();
    write(src: any): void;
    peek(dest: any, offset: any): void;
    remove(n: any): void;
}
/**
 * A TCP connection of the pod. on(event, fn), one listener per event:
 *   connect    the pod accepted a connection of connect()
 *   data       bytes of the pod: a view of the frame, copy what stays
 *   shutdown   the pod closed its side; it may still read
 *   close      the pod reset the connection, or does not answer any more
 */
export declare class TCPConnection {
    #private;
    net: Network;
    key: string;
    ip: Uint8Array<ArrayBufferLike>;
    port: number;
    podPort: number;
    podIP: Uint8Array<ArrayBufferLike> | null;
    state: string;
    pending: boolean;
    syn: any;
    listeners: {};
    out: SendBuffer;
    inFlight: number;
    seq: number;
    ack: number;
    podWindow: number;
    segment: number;
    synAgain: boolean;
    closing: boolean;
    finState: string;
    unread: boolean;
    waiting: ((value: void | PromiseLike<void>) => void) | null;
    paused: boolean;
    timer: number | null;
    patience: number;
    tries: number;
    /**
     * @param {Network} net
     * @param {{key: string, ip: Uint8Array, port: number, podPort: number, podIP?: Uint8Array | null}} o ip and port: the
     *   side that is not the pod; podIP: an address of the pod other than its own, or one behind it
     */
    constructor(net: Network, { key, ip, port, podPort, podIP }: {
        key: string;
        ip: Uint8Array;
        port: number;
        podPort: number;
        podIP?: Uint8Array | null;
    });
    on(event: any, fn: any): void;
    connect(): void;
    /**
     * The other end of a connection that the pod opened is another pod: the kernels talk to each
     * other from the SYN on. The parameters are those of Flow.forward (flows.mjs).
     */
    forward(ip: any, port: any, link: any): void;
    /** answers the SYN of a connection that the pod opened */
    accept(): void;
    /**
     * Refuses a connection that the pod opened, or aborts one.
     * @param {number} [code] HOST (flows.mjs): there is no such host
     */
    reset(code?: number): void;
    /** forgets a connection without an answer: the next SYN of the pod is a new one */
    drop(): void;
    /** the pod has ended the connection, or does not know it any more */
    lost(): void;
    /** The SYN of this connection once more? Then the pod did not get our answer. */
    repeats(t: any): boolean;
    release(): void;
    /**
     * Resolves when the pod has taken most of what was written, or the connection is gone: a
     * writer with a lot of data waits for it. One writer at a time.
     * @returns {Promise<void>}
     */
    room(): Promise<void>;
    /** Closes the window: the pod stops to send. What is on its way still comes (up to WINDOW). */
    pause(): void;
    /** Opens the window again. */
    resume(): void;
    opened(t: any, frame: any): void;
    /** a segment of the pod */
    receive(t: any): void;
    write(data: any): void;
    /** a FIN after everything that was written; the pod may still send */
    close(): void;
    /**
     * As close(), and nobody reads what the pod still sends: once everything that was written is there, data of
     * the pod gets a RST, as from a kernel whose program has closed the socket. Else the pod would send on for
     * nobody, or wait forever for a closed window.
     */
    end(): void;
}
/** The network of one pod. */
export declare class Network {
    #private;
    mac: Uint8Array<ArrayBuffer>;
    podMAC: Uint8Array<ArrayBuffer>;
    mss: number;
    segment: number;
    deliver: (frame: Uint8Array) => void;
    connections: Map<any, any>;
    /** the packets to and from other pods */
    flows: Flows;
    fragments: Map<any, any>;
    /** @type {ArrayBuffer[]} buffers of SPARE bytes that nobody uses */
    spares: ArrayBuffer[];
    nextPort: number;
    nextID: number;
    /**
     * A connection that the pod opens (c.ip, c.port). True: the caller answers it later with
     * c.accept(), c.forward(), c.reset() or c.drop(). Repeated SYNs are ignored meanwhile.
     * @type {((c: TCPConnection) => boolean) | null}
     */
    claimTCP: ((c: TCPConnection) => boolean) | null;
    /**
     * The first packet of the pod to an address and port with UDP, or a ping (flow.proto;
     * flow.ip, flow.port). True: the caller answers it later with flow.forward(), flow.reset(),
     * flow.drop() or, a ping, flow.accept(). The packets wait meanwhile.
     * @type {((flow: object) => boolean) | null}
     */
    claimFlow: ((flow: object) => boolean) | null;
    /**
     * A DNS query. A promise of the message of the answer, or undefined: every name is OUTSIDE.
     * @type {((query: Uint8Array) => Promise<Uint8Array | null> | undefined) | null}
     */
    resolveDNS: ((query: Uint8Array) => Promise<Uint8Array | null> | undefined) | null;
    /**
     * An IP packet to another address than the gateway, before anything here looks at it. True:
     * the caller took it (a copy: the packet is a view of the frame) and brings it to another
     * kernel, with inject() there. For nodes that are neighbours; its checksums are missing and it is as
     * large as the kernel made it.
     * @type {((packet: Uint8Array, to: Uint8Array) => boolean) | null}
     */
    claimIP: ((packet: Uint8Array, to: Uint8Array) => boolean) | null;
    /** @type {typeof fetch} */
    fetch: typeof fetch;
    /**
     * Calls fn once the kernel of the pod gives its thread away, or a moment later while it stays
     * busy (boot() of kernel.mjs): what the pod sends in one run can go on in one piece.
     * @type {(fn: () => void) => void}
     */
    defer: (fn: () => void) => void;
    ip: Uint8Array<ArrayBuffer> | undefined;
    gateway: Uint8Array<ArrayBuffer> | undefined;
    /**
     * @param {object} o
     * @param {string} o.ip of the pod
     * @param {string} o.gateway our address
     * @param {number} [o.mtu]
     * @param {(frame: Uint8Array) => void} o.deliver takes a frame for the pod
     */
    constructor({ ip, gateway, mtu, deliver }: {
        ip: string;
        gateway: string;
        mtu?: number;
        deliver: (frame: Uint8Array) => void;
    });
    /** Gives the pod another address (a kernel that booted before its pod was known). */
    setAddress(ip: any, gateway: any): void;
    /**
     * Opens a connection to a port of the pod.
     * @param {number} podPort
     * @param {string | Uint8Array} [from] the address that the pod sees, the gateway without it
     * @param {string | Uint8Array} [to] an address of the pod other than its own: 127.0.0.1 is
     *   what listens for the pod alone. The kernel needs route_localnet for it (init.c).
     */
    connect(podPort: number, from?: string | Uint8Array, to?: string | Uint8Array): TCPConnection;
    /** A frame of the pod, in a buffer of its own that the network keeps. */
    receive(f: any): void;
    /**
     * A frame of n bytes; a large one is in a buffer that was used before, and is not cleared.
     * @param {number} n
     */
    frame(n: number): Uint8Array<ArrayBuffer>;
    /**
     * Nobody reads the frame anymore: the next large frame may use its buffer.
     * @param {Uint8Array} frame
     */
    recycle(frame: Uint8Array): void;
    /** An IP packet from another kernel (claimIP) for this one. mayDrop: as deliver of net.mjs. */
    inject(packet: any, mayDrop: any): void;
    /**
     * Answers a packet of the pod that nobody takes: a RST on TCP, else an ICMP error.
     * @param {Uint8Array} f
     * @param {number} code of "destination unreachable": HOST or PORT
     */
    refuse(f: Uint8Array, code: number): void;
    /** Answers a ping of the pod, from the address that it asked. */
    pong(f: any): void;
    sendTCP(from: any, port: any, podPort: any, { flags, seq, ack, window, size, copy, podIP }: {
        ack: any;
        copy: any;
        flags: any;
        podIP: any;
        seq: any;
        size?: number | undefined;
        window: any;
    }): void;
}
export {};
