export declare function machine(handle: any, name: any): Promise<any>;
export declare function parse(name: any, text: any): {
    name: any;
    cpu: number;
    memory: number;
    received: any;
    sent: any;
} | null;
