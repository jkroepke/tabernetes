// The client sends all its requests with the fetch of undici. Here they go to the
// cluster of the page. The function is a global: the dev server of Vite loads this file
// twice, once for the page and once inside of the client.
const key = Symbol.for("tabernetes.sdk.fetch");

export const useFetch = (fetch) => { globalThis[key] = fetch; };
export const fetch = async (...args) => {
  if (!globalThis[key]) throw new Error("useFetch(cluster.api.fetch) comes first");
  return globalThis[key](...args);
};

// for proxies and certificates, which a page does not need
export class Agent {}
export class ProxyAgent {}
