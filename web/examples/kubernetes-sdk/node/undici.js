// The client sends all its requests with the fetch of undici. Here they go to the
// cluster of the page.
let send = () => { throw new Error("useFetch(cluster.api.fetch) comes first"); };

export const useFetch = (fetch) => { send = fetch; };
export const fetch = (...args) => send(...args);

// for proxies and certificates, which a page does not need
export class Agent {}
export class ProxyAgent {}
