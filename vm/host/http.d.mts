/**
 * Serves the requests of a connection that the pod opened.
 * @param {import("./tcpip.mjs").TCPConnection} c
 * @param {{fetch: typeof fetch}} net
 */
export declare function serveHTTP(c: import("./tcpip.mjs").TCPConnection, net: {
    fetch: typeof fetch;
}): void;
