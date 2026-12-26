// cluster.api of the npm package: fetch and WebSocket for kube-apiserver, for the
// Kubernetes clients that a page brings (docs/Embedding.md). Go sends the request
// (apiJS in k8s/tabernetes/proxyport.go) and adds the credentials of the admin, so
// the page never has them.
import { requestOf, streamed } from "./portfetch.js";
import { portWebSocket } from "./socket.js";

// The name that kube-apiserver has for the pods. Clients want a URL, and
// this one is in the certificate.
export const API_SERVER = "https://kubernetes.default.svc";

// apiFetch sends with api(request, port, gone) of the session (portfetch.js).
export async function apiFetch(api, input, init) {
  let url;
  try { url = new URL(input instanceof Request ? input.url : input, API_SERVER); } catch { throw new TypeError(`fetch: ${input} is not a URL`); }
  if (url.origin !== API_SERVER) throw new TypeError(`fetch: ${url.href} is not an address below ${API_SERVER}`);
  const { method, signal, headers, body } = await requestOf(input, url, init, "application/json");
  return streamed(api, { method, path: url.pathname + url.search, headers: [...headers], body }, { url: url.href, signal });
}

// apiWebSocket makes the class. A browser does not ask a service worker about a
// WebSocket, so the client has to take this one.
export const apiWebSocket = (connect) => portWebSocket(connect, (address) => {
  const url = URL.parse(address, API_SERVER);
  if (url?.host !== new URL(API_SERVER).host || !["https:", "wss:"].includes(url.protocol)) return null;
  url.protocol = "wss:";
  return { url: url.href, request: { type: "socket", path: url.pathname + url.search } };
});
