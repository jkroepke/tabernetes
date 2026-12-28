/**
 * @param {(line: string) => void} onLine
 * @returns the device for `devices` of boot() (kernel.mjs), with send(line) and sendBytes(bytes)
 */
export declare function podline(onLine: (line: string) => void): {
    (ctx: any): {
        pod_read(ptr: any, len: any): number;
        pod_write(ptr: any, len: any): any;
    };
    /** bytes for init, as they are */
    sendBytes: (bytes: any) => void;
    send: (text: any) => void;
};
