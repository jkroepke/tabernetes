// fetch of the npm package: a request to an address of the cluster, with the
// arguments and the answer of the fetch of the browser. Go runs it
// (k8s/tabernetes/proxyport.go), as for proxy, so there is no CORS.
import { requestOf, streamed } from "./portfetch.ts";
import { parse } from "./proxyhost.ts";
import { portWebSocket, type Connect } from "./socket.ts";
import type { SendRequest } from "./types.ts";

const REDIRECT = [301, 302, 303, 307, 308];

// clusterFetch sends with serve(request, port, gone) of the session (portfetch.ts).
export async function clusterFetch(serve: SendRequest, input: string | URL | Request, init?: RequestInit): Promise<Response> {
  let url;
  try { url = new URL(input instanceof Request ? input.url : input); } catch { throw new TypeError(`fetch: ${input} is not an absolute URL`); }
  let { method, body, ...rest } = await requestOf(input, url, init, "*/*");
  const { signal, redirect, headers } = rest;
  url.hash = "";
  for (let hops = 0; ; hops++) {
    const to = parse(url.href);
    if (!to) throw new TypeError(`fetch: ${url.href} is not an address of the cluster`);
    const res = await streamed(serve, { type: "tabernetes-proxy", target: to.target, method, path: `/${to.path}`, headers: [...headers], body }, { url: url.href, signal });
    const location = REDIRECT.includes(res.status) && res.headers.get("location");
    if (!location || redirect === "manual") return Object.defineProperty(res, "redirected", { value: hops > 0 }); // the constructor does not take it
    void res.body?.cancel();
    if (redirect === "error") throw new TypeError(`fetch ${url.href}: redirect to ${location}`);
    if (hops === 20) throw new TypeError(`fetch ${url.href}: too many redirects`);
    // the rules of the Fetch standard
    if (res.status === 303 ? method !== "HEAD" : res.status < 303 && method === "POST") {
      if (method !== "GET") for (const h of ["content-encoding", "content-language", "content-location", "content-type"]) headers.delete(h);
      method = "GET";
      body = null;
    }
    const next = new URL(location, url);
    next.hash = "";
    if (next.origin !== url.origin) headers.delete("authorization");
    url = next;
  }
}

// clusterWebSocket makes the WebSocket for the same addresses. connect resolves with
// serve(request, port, gone).
export const clusterWebSocket = (connect: Connect) => portWebSocket(connect, (address) => {
  const url = URL.parse(address);
  if (!url || !/^(http|ws)s?:$/.test(url.protocol)) return null;
  url.protocol = url.protocol.replace("ws", "http");
  const to = parse(url.href);
  url.protocol = url.protocol.replace("http", "ws");
  return to && { url: url.href, request: { type: "tabernetes-socket", target: to.target, path: `/${to.path}`, headers: [["user-agent", navigator.userAgent]] } };
});
