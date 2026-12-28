export declare class SHA256 {
    #private;
    h: Uint32Array<ArrayBuffer>;
    w: Uint32Array<ArrayBuffer>;
    buf: Uint8Array<ArrayBuffer>;
    n: number;
    len: number;
    update(d: any): this;
    hex(): string;
}
