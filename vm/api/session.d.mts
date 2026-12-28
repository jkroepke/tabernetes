export declare class Process {
    #private;
    conn: import("../host/tcpip.mjs").TCPConnection;
    head: Uint8Array<ArrayBuffer>;
    got: number;
    left: number;
    small: any[];
    acked: ((value: any) => void) | null;
    writes: Promise<void>;
    over: boolean;
    listener: ((stream: number, chunk: Uint8Array) => void) | null;
    early: any[];
    /** resolves with the exit code (128 + n after signal n), rejects when the machine or the connection ends before */
    exited: Promise<any>;
    exit: (value: any) => void;
    fail: (reason?: any) => void;
    started: Promise<any>;
    start: (value: any) => void;
    refuse: (reason?: any) => void;
    /** @param {import("../host/tcpip.mjs").TCPConnection} conn */
    constructor(conn: import("../host/tcpip.mjs").TCPConnection, request: any);
    /**
     * stdout (1) and stderr (2; never with a tty). chunk is a view: copy what stays.
     * @param {(stream: number, chunk: Uint8Array) => void} fn
     */
    listen(fn: (stream: number, chunk: Uint8Array) => void): void;
    /** Writes to stdin; resolves when the process has room for more. data must not change until then. */
    write(data: any): Promise<void>;
    /** The end of stdin, after what was written. */
    end(): Promise<void>;
    resize({ rows, cols }: {
        cols: any;
        rows: any;
    }): void;
    /** @param {number} signal for the process and its group */
    kill(signal: number): void;
    /** Holds the output up: the process waits once its pipe is full. */
    pause(): void;
    resume(): void;
}
/** Runs what the request says; resolves once the process runs. */
export declare function openSession(conn: any, request: any): Promise<Process>;
