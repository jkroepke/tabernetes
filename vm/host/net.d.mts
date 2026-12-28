import { Network } from "./tcpip.mjs";
/**
 * @param {object} o
 * @param {string} o.ip address of the pod
 * @param {string} o.gateway address of the other side
 * @param {number} [o.mtu] of eth0 (default 1500; TCP segments of the kernel are as large as an
 *   IP packet with any MTU)
 * @param {string} [o.mac]
 * @param {object} [o.stats] filled with {tx, txBytes, rx, rxBytes, dropped}
 * @returns the device for `devices` of boot() (kernel.mjs); its `network` has the hooks and
 *   connect() for connections to the pod
 */
export declare function net(o: {
    ip: string;
    gateway: string;
    mtu?: number;
    mac?: string;
    stats?: object;
}): {
    ({ memory, raise, defer }: {
        defer: any;
        memory: any;
        raise: any;
    }): {
        net_open(macPtr: any, mtuPtr: any): number;
        net_tx(segs: any, n: any, flags: any, tcp: any): number;
        net_rx_len(): any;
        net_rx(segs: any, n: any): any;
    };
    network: Network;
};
