import { jitHost } from "./jit.mjs";
/**
 * The compiler of that thread.
 * @param {WebAssembly.Module} cpu
 * @returns {Promise<{x: WebAssembly.Exports, u8: Uint8Array, compile: Function, machine: Function}>}
 *   its instance of the CPU; what makes a module of a page; what a machine asks (see library)
 */
export declare function compiler(cpu: WebAssembly.Module): Promise<{
    x: WebAssembly.Exports;
    u8: Uint8Array;
    compile: Function;
    machine: Function;
}>;
/** The modules of all machines: {machine: adds one, {get, news}; forget: gives all modules up}. */
export declare function library(compile: any, most?: number): {
    machine: () => {
        /** The answer to a page. */
        get(sent: any): any;
        /** The numbers of the pages that came since the last call, at first of all that are there. */
        news(): any[];
    };
    forget(): void;
};
/** Compiles for the machine at the other end of the port. An error of it is one of the worker (onerror). */
export declare function compileFor(port: any): void;
/**
 * The imports ahead, ready and known of the CPU of a machine.
 * @param {WebAssembly.Memory} memory
 * @param {WebAssembly.Module} cpu
 * @param {{postMessage: (message: any, transfer?: any[]) => void, onmessage: any}} port to the other thread
 * @param {ReturnType<typeof jitHost>} jit
 */
export declare function aheadHost(memory: WebAssembly.Memory, cpu: WebAssembly.Module, port: {
    postMessage: (message: any, transfer?: any[]) => void;
    onmessage: any;
}, jit: ReturnType<typeof jitHost>): {
    ahead: (at: any, len: any) => void;
    ready: (at: any) => 0 | 1 | 2;
    known: (hash: any) => number;
};
