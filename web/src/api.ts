// cluster.api of the npm package: fetch and WebSocket for kube-apiserver, from
// the page (docs/Kubernetes API.md). Go sends the request
// (apiJS in k8s/tabernetes/proxyport.go) and adds the credentials of the admin, so
// the page never has them.
import { requestOf, streamed } from "./portfetch.ts";
import { portWebSocket, type Connect } from "./socket.ts";
import type { SendRequest } from "./types.ts";

// The name that kube-apiserver has for the pods. Clients want a URL, and
// this one is in the certificate.
export const API_SERVER = "https://kubernetes.default.svc";

// apiFetch sends with api(request, port, gone) of the session (portfetch.ts).
export async function apiFetch(api: SendRequest, input: string | URL | Request, init?: RequestInit): Promise<Response> {
  let url;
  try { url = new URL(input instanceof Request ? input.url : input, API_SERVER); } catch { throw new TypeError(`fetch: ${input} is not a URL`); }
  if (url.origin !== API_SERVER) throw new TypeError(`fetch: ${url.href} is not an address below ${API_SERVER}`);
  const { method, signal, headers, body } = await requestOf(input, url, init, "application/json");
  return streamed(api, { method, path: url.pathname + url.search, headers: [...headers], body }, { url: url.href, signal });
}

// apiWebSocket makes the class. A browser does not ask a service worker about a
// WebSocket, so the client has to take this one.
export const apiWebSocket = (connect: Connect) => portWebSocket(connect, (address) => {
  const url = URL.parse(address, API_SERVER);
  if (url?.host !== new URL(API_SERVER).host || !["https:", "wss:"].includes(url.protocol)) return null;
  url.protocol = "wss:";
  return { url: url.href, request: { type: "socket", path: url.pathname + url.search } };
});
