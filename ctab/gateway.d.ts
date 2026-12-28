import { PortSocket } from "./nodegateway.js";
/**
 * The gateway of the options of a page.
 * @param {string | URL | {url: string | URL, token?: string} | false | null | undefined} option
 * @returns {{url: string, token: string} | false | undefined} false: also no node of join --docker
 */
export declare function gatewayOption(option: string | URL | {
    url: string | URL;
    token?: string;
} | false | null | undefined): {
    url: string;
    token: string;
} | false | undefined;
/**
 * Lets the browser ask the visitor, when a public page has a gateway on their computer or in their
 * network: Chrome (147) allows such a WebSocket only with a permission. It asks for a window, but not
 * for the shared worker, which needs the gateway first (DNS) and would only fail.
 * @param {{url: string, token: string}} gateway
 */
export declare function askForLocal({ url, token }: {
    url: string;
    token: string;
}): void;
/** The connection of one worker to the gateway. */
export declare class Gateway {
    #private;
    node: boolean;
    dial: (() => PortSocket) | (() => WebSocket);
    name: any;
    network: import("../vm/host/tcpip.mjs").Network | undefined;
    ws: PortSocket | WebSocket | null;
    waiting: any[];
    failed: number;
    last: number;
    streams: Map<any, any>;
    packets: Map<any, any>;
    link: (frame: any) => void;
    /**
     * @param {{url: string, token: string} | (() => Promise<MessagePort | null>)} to of gatewayOption, or
     *   what makes a data channel to a node (nodegateway.js)
     * @param {import("../vm/host/tcpip.mjs").Network} [network] of the pod; DNS needs none
     */
    constructor(to: {
        url: string;
        token: string;
    } | (() => Promise<MessagePort | null>), network?: import("../vm/host/tcpip.mjs").Network);
    /** Opens a connection of the pod, which waits for its answer (claimTCP of Network). */
    connect(c: any): void;
    /** Sends the packets of a UDP flow or a ping of the pod there (claimFlow of Network). */
    forward(flow: any): void;
    /**
     * Asks the name server of the gateway.
     * @param {Uint8Array} query a DNS message
     * @param {boolean} [tcp] whether the pod asks over TCP: then the answer may have any size
     * @returns {Promise<Uint8Array | null>} the answer, null without one
     */
    resolve(query: Uint8Array, tcp?: boolean): Promise<Uint8Array | null>;
}
