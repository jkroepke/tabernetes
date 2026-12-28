import { Gateway } from "./gateway.js";
export declare const unsupported: string;
export declare function preload({ kernelURL, cpuURL }: {
    cpuURL: any;
    kernelURL: any;
}): void;
export declare function postStart(worker: any, m: any, transfer?: any[]): Promise<void>;
export declare function workerError(e: any): any;
export declare function prepareWorker({ workerURL, kernelURL, cpuURL, initURL }: {
    cpuURL: any;
    initURL: any;
    kernelURL: any;
    workerURL: any;
}): void;
export declare function takeWorker(url: any): any;
export declare function severalWorker(url: any, kernelURL: any, isolated: any, usual: any): {
    onmessage: null;
    onerror: null;
    postMessage(m: any, transfer?: any[]): void;
    terminate(): void;
};
/**
 * @param {{version: string, unsupported: string, workerURL: string, kernelURL: string, cpuURL: string, severalURL?: string,
 *   several?: boolean, initURL: string, registry?: any, internet?: {url: string, token: string} | false, tab?: string,
 *   spawn?: (url: string, options?: {direct?: boolean, several?: string}) => any, node?: boolean,
 *   isolated?: ReturnType<typeof import("./isolated.js").isolatedWorkers>, noSpare?: boolean}} o
 */
export declare function vmAPI({ version, unsupported, workerURL, kernelURL, cpuURL, severalURL, several, initURL, registry, internet, tab, spawn, node, isolated, noSpare }: {
    version: string;
    unsupported: string;
    workerURL: string;
    kernelURL: string;
    cpuURL: string;
    severalURL?: string;
    several?: boolean;
    initURL: string;
    registry?: any;
    internet?: {
        url: string;
        token: string;
    } | false;
    tab?: string;
    spawn?: (url: string, options?: {
        direct?: boolean;
        several?: string;
    }) => any;
    node?: boolean;
    isolated?: ReturnType<typeof import("./isolated.js").isolatedWorkers>;
    noSpare?: boolean;
}): {
    version: string;
    /** what each of the machines uses (usage.js) */
    usage: () => Promise<any[]>;
    /** resolves once the machines that were told to stop have written back their volumes */
    stopped: () => Promise<any[]>;
    unsupported: string;
    registry: any;
    readonly internet: Gateway | undefined;
    start(opts: any, on: any): {
        ended: boolean;
        link(other: any, port: any): void;
        unlink(other: any): void;
        forward(id: any, ip: any, port: any, other: any): void;
        answer(id: any): void;
        refuse(id: any, noHost: any): void;
        outside(id: any): void;
        drop(id: any): void;
        leave(): void;
    } & {
        setMemory(bytes: any): void;
        cpuTime(): Promise<any>;
        recheck(): void;
        connect(port: any, onConnect: any, onData: any, onEnd: any, onClose: any, flow?: boolean, to?: undefined): {
            write(data: any, owned: any): void;
            read(n: any): void;
            end(): void;
            close(): void;
        };
        accept(id: any, onData: any, onEnd: any, onClose: any, flow?: boolean): {
            write(data: any, owned: any): void;
            read(n: any): void;
            end(): void;
            close(): void;
        };
        uplink(port: any): void;
        egress(allowed: any): void;
        serviceIPs(ips: any): void;
        config(c: any): void;
        update(name: any, volume: any): void;
        command(line: any): void;
        add(c: any): void;
        stop(): Promise<any>;
    };
};
