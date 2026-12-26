// cluster.api of the npm package: fetch for kube-apiserver, for the Kubernetes
// clients that a page brings (docs/Embedding.md). Go sends the request
// (apiJS in k8s/tabernetes/proxyport.go) and adds the credentials of the admin, so
// the page never has them. Unlike cluster.fetch the body streams, because a watch or
// the log of a pod has no end, and an AbortSignal ends the request in the cluster.

// The name that kube-apiserver has for the pods. Clients want a URL, and
// this one is in the certificate.
export const API_SERVER = "https://kubernetes.default.svc";

const NULL_BODY = [101, 204, 205, 304];

// apiFetch sends with api(request, port, gone), and gets the answer on the port. gone
// is called when the control plane ends before; api may return a function that
// says that nobody waits for that anymore (bridge.js).
export async function apiFetch(api, input, init) {
  let url;
  try { url = new URL(input instanceof Request ? input.url : input, API_SERVER); } catch { throw new TypeError(`fetch: ${input} is not a URL`); }
  if (url.origin !== API_SERVER) throw new TypeError(`fetch: ${url.href} is not an address below ${API_SERVER}`);
  const req = new Request(input instanceof Request ? input : url, init);
  const { method, signal } = req;
  const headers = new Headers(req.headers);
  if (!headers.has("accept")) headers.set("accept", "application/json");
  if (!headers.has("user-agent")) headers.set("user-agent", navigator.userAgent);
  const body = method === "GET" || method === "HEAD" ? null : await req.arrayBuffer();
  signal.throwIfAborted();

  const { port1: port, port2 } = new MessageChannel();
  return new Promise((resolve, reject) => {
    let control; // of the body, once there is an answer
    let ended = false;
    const waiting = []; // chunks that nobody has read yet
    let wake = null;
    // end closes the port, and gives the error to who waits: for the answer or the body
    const end = (err) => {
      if (ended) return;
      ended = true;
      signal.removeEventListener("abort", abort);
      forget?.();
      port.close();
      if (err) (control ? control.error(err) : reject(err));
      wake?.();
    };
    const abort = () => { port.postMessage(null); end(signal.reason); };
    const failed = (why) => end(new TypeError(`fetch ${url.href}: ${why}`));
    signal.addEventListener("abort", abort);

    const stream = () => new ReadableStream({
      start(c) { control = c; },
      async pull() {
        if (!waiting.length) await new Promise((r) => { wake = r; });
        wake = null;
        if (ended) return;
        const chunk = waiting.shift();
        if (chunk) {
          control.enqueue(chunk);
          port.postMessage("more"); // Go sends only so many ahead
        } else {
          control.close();
          end();
        }
      },
      cancel() { port.postMessage(null); end(); },
    }, { highWaterMark: 0 });

    port.onmessage = ({ data }) => {
      if (ended) return;
      if (data?.error) return failed(data.error);
      if (control) { waiting.push(data); wake?.(); return; }
      const empty = NULL_BODY.includes(data.status) || method === "HEAD";
      const res = new Response(empty ? null : stream(), { status: data.status, statusText: data.statusText, headers: data.headers });
      if (empty) end();
      resolve(Object.defineProperty(res, "url", { value: url.href })); // the constructor does not take it
    };
    const forget = api({ method, path: url.pathname + url.search, headers: [...headers], body }, port2, () => failed("the control plane is gone"));
  });
}
