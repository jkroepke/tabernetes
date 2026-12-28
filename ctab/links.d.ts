export declare function peer(send: any): {
    ended: boolean;
    link(other: any, port: any): void;
    unlink(other: any): void;
    forward(id: any, ip: any, port: any, other: any): void;
    answer(id: any): void;
    refuse(id: any, noHost: any): void;
    outside(id: any): void;
    drop(id: any): void;
    leave(): void;
};
export declare function nodePeer(port: any): {
    ended: boolean;
    link(other: any, port: any): void;
    unlink(other: any): void;
    forward(id: any, ip: any, port: any, other: any): void;
    answer(id: any): void;
    refuse(id: any, noHost: any): void;
    outside(id: any): void;
    drop(id: any): void;
    leave(): void;
};
export declare function podLinks(network: any): {
    add(n: any, port: any): void;
    remove(n: any): void;
    sender: (n: any) => any;
};
