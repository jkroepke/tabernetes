/**
 * An error of the runtime. code tells what happened, for programs (index.d.mts lists them), and
 * errno why a program did not start.
 */
export declare class WebtuxError extends Error {
    code: any;
    errno: any;
    constructor(code: any, message: any, options: any);
}
/** The error of a program that init could not start. */
export declare function execError(message: any): WebtuxError;
export declare const packError: (e: any) => {
    code: any;
    errno: any;
    message: string;
};
export declare const unpackError: (e: any) => Error;
