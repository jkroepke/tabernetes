/** Writes a number for which another thread waits with `changed`. */
export declare function say(box: any, at: any, value: any): void;
/** Waits until the number is no longer `value`, and returns it. When that takes long, it sleeps: the other thread may need the core. */
export declare function changed(box: any, at: any, value: any): bigint;
/** ms on one clock for all threads of the machine */
export declare const clock: () => number;
/**
 * How long a CPU sleeps, for busy() of kernel.mjs. The two numbers are in us: the sum, and since when it
 * sleeps now (0: it does not). Another thread reads the second one first: in between it can only
 * count too much sleep, never too little.
 * @param {BigInt64Array} at
 */
export declare const sleeper: (at: BigInt64Array) => {
    sleep(): void;
    wake(): void;
};
/** a CPU that waits for another one gives its core back for a moment, unless the word at changed */
export declare const naps: (i32: any) => (at: any, value: any) => void;
/**
 * Runs CPU d.cpu; it returns when the CPU waits for its start.
 * @param {object} d the message of kernel.mjs
 * @param {(message: object) => void} post answers: {ready}, {exit}, {error}
 */
export declare function run(d: object, post: (message: object) => void): Promise<void>;
