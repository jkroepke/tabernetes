/** how many a machine can have: the kernel is built for so many */
export declare const MAX_CPUS = 8;
export type NodeVM = {
    connectionState: RTCPeerConnectionState;
    error: string;
    ready: boolean;
    onconnectionstatechange: (() => void) | null;
    open: (label?: string) => Promise<any>;
    close: () => void;
    usage: () => Promise<{
        name: string;
        cpu: number;
        memory: number;
        received: number;
        sent: number;
    }[]>;
    shell: (element: HTMLElement, options: {
        command?: string[];
        openTerm: Function;
    }) => Promise<{
        terminal: any;
        exited: Promise<number>;
        close: () => void;
    }>;
};
/**
 * @typedef {object} NodeVM
 * @property {RTCPeerConnectionState} connectionState
 * @property {string} error
 * @property {boolean} ready
 * @property {(() => void) | null} onconnectionstatechange
 * @property {(label?: string) => Promise<any>} open
 * @property {() => void} close
 * @property {() => Promise<{name: string, cpu: number, memory: number, received: number, sent: number}[]>} usage
 * @property {(element: HTMLElement, options: {command?: string[], openTerm: Function}) => Promise<{terminal: any, exited: Promise<number>, close: () => void}>} shell
 */
/**
 * @param {{vm: any, image: string, registry?: any, info: {name: string, ip: string, caHash: string}, token: string, cpus?: number,
 *   verbose?: boolean, uplink: MessagePort, onChannel: (channel: any) => void, log: (text: string) => void,
 *   progress?: (p: {loaded: number, total: number}) => void, pulled?: (m: {present: boolean, size: number, ms: number}) => void}} o
 * @returns {NodeVM}
 */
export declare function nodeVM({ vm, image, registry, info, token, cpus, verbose, uplink, onChannel, log, progress, pulled }: {
    vm: any;
    image: string;
    registry?: any;
    info: {
        name: string;
        ip: string;
        caHash: string;
    };
    token: string;
    cpus?: number;
    verbose?: boolean;
    uplink: MessagePort;
    onChannel: (channel: any) => void;
    log: (text: string) => void;
    progress?: (p: {
        loaded: number;
        total: number;
    }) => void;
    pulled?: (m: {
        present: boolean;
        size: number;
        ms: number;
    }) => void;
}): NodeVM;
