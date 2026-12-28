export declare const modulesTable: () => WebAssembly.ExportValue;
/**
 * @param {WebAssembly.Memory} memory
 * @param {(error: Error, code: Uint8Array) => void} [onError] a module that could not be made
 */
export declare function jitHost(memory: WebAssembly.Memory, onError?: (error: Error, code: Uint8Array) => void): {
    modules: number;
    bytes: number;
    failed: (error: Error, code: Uint8Array) => void;
    /** @type {WebAssembly.Module | undefined} what jit() takes for code 0 (ahead.mjs) */
    module: WebAssembly.Module | undefined;
    /** @type {WebAssembly.Table} the table of the CPU, set before a64_init() */
    table: WebAssembly.Table;
    /** @type {(code: number, len: number, slot: number) => number} */
    jit: (code: number, len: number, slot: number) => number;
};
