export declare const HELLO = 8;
/**
 * The node is connected. It is a gateway if its agent says so.
 * @param {string} name
 * @param {(tab?: string) => Promise<MessagePort>} open makes a data channel "gateway", through that tab if it can
 */
export declare function nodeUp(name: string, open: (tab?: string) => Promise<MessagePort>): Promise<void>;
/** The node is gone. */
export declare function nodeDown(name: any): void;
export declare const nodeGateway: {
    readonly available: boolean;
    /** fn(available) runs when that changes. Returns what ends it. */
    watch(fn: any): () => void;
    /** Resolves to a MessagePort to the first node that answers, or null. */
    connect(tab: any): Promise<any>;
};
/**
 * What Gateway (gateway.js) uses of a WebSocket, over the MessagePort of a data channel (pipe in tabs.ts).
 * That gives ArrayBuffers, null for the end, and {full} when more waits than the channel takes.
 */
export declare class PortSocket {
    #private;
    readyState: number;
    bufferedAmount: number;
    onopen: any;
    onmessage: any;
    onclose: any;
    /** @param {Promise<MessagePort | null>} port */
    constructor(port: Promise<MessagePort | null>);
    send(b: any): void;
    close(): void;
}
