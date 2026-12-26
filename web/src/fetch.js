// fetch of the npm package: a request to an address of the cluster, with the
// arguments and the answer of the fetch of the browser. Go runs it
// (k8s/tabernetes/proxy.go), as for proxy, so there is no CORS.
import { parse } from "./proxyhost.js";

const NULL_BODY = [101, 204, 205, 304];
const REDIRECT = [301, 302, 303, 307, 308];

// clusterFetch sends with proxy(target, method, path, headers, body).
export async function clusterFetch(proxy, input, init) {
  let url;
  try { url = new URL(input instanceof Request ? input.url : input); } catch { throw new TypeError(`fetch: ${input} is not an absolute URL`); }
  const req = new Request(input instanceof Request ? input : url, init);
  const { signal, redirect } = req;
  const headers = new Headers(req.headers);
  if (!headers.has("accept")) headers.set("accept", "*/*");
  if (!headers.has("user-agent")) headers.set("user-agent", navigator.userAgent);
  let { method } = req;
  let body = method === "GET" || method === "HEAD" ? null : new Uint8Array(await req.arrayBuffer());
  signal.throwIfAborted();
  const aborted = new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  url.hash = "";
  for (let hops = 0; ; hops++) {
    const to = parse(url.href);
    if (!to) throw new TypeError(`fetch: ${url.href} is not an address of the cluster`);
    let r;
    try {
      r = await Promise.race([proxy(to.target, method, `/${to.path}`, [...headers], body?.length ? body : null), aborted]);
    } catch (err) {
      if (signal.aborted) throw signal.reason;
      throw new TypeError(`fetch ${url.href}: ${err.message}`, { cause: err });
    }
    const answer = new Headers(r.headers);
    const location = REDIRECT.includes(r.status) && answer.get("location");
    if (!location || redirect === "manual") {
      const res = new Response(NULL_BODY.includes(r.status) ? null : r.body, { status: r.status, statusText: r.statusText, headers: answer });
      // the constructor takes neither
      return Object.defineProperties(res, { url: { value: url.href }, redirected: { value: hops > 0 } });
    }
    if (redirect === "error") throw new TypeError(`fetch ${url.href}: redirect to ${location}`);
    if (hops === 20) throw new TypeError(`fetch ${url.href}: too many redirects`);
    // the rules of the Fetch standard
    if (r.status === 303 ? method !== "HEAD" : r.status < 303 && method === "POST") {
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
