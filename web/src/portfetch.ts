// What cluster.fetch (fetch.ts) and cluster.api.fetch (api.ts) share: a request that
// Go answers on a MessagePort (response in k8s/tabernetes/proxyport.go). The body
// streams, because a watch or the log of a pod has no end, and an AbortSignal ends the
// request in the cluster.
import type { SendRequest } from "./types.ts";

const NULL_BODY = [101, 204, 205, 304];

// requestOf reads the arguments of fetch, with the headers that a browser adds.
export async function requestOf(input: string | URL | Request, url: URL, init: RequestInit | undefined, accept: string) {
  const req = new Request(input instanceof Request ? input : url, init);
  const { method, signal, redirect } = req;
  const headers = new Headers(req.headers);
  if (!headers.has("accept")) headers.set("accept", accept);
  if (!headers.has("user-agent")) headers.set("user-agent", navigator.userAgent);
  const body = method === "GET" || method === "HEAD" ? null : await req.arrayBuffer();
  signal.throwIfAborted();
  return { method, signal, redirect, headers, body };
}

// streamed resolves with the Response of request. send(request, port, gone) gives it to
// Go. gone is called when the control plane ends before; send may return a function
// that says that nobody waits for that anymore (bridge.ts).
export function streamed(send: SendRequest, request: { method: string } & Record<string, unknown>, { url, signal }: { url: string; signal: AbortSignal }): Promise<Response> {
  const { port1: port, port2 } = new MessageChannel();
  return new Promise((resolve, reject) => {
    let control: ReadableStreamDefaultController<Uint8Array> | undefined; // of the body, once there is an answer
    let ended = false;
    const waiting: Uint8Array[] = []; // chunks that nobody has read yet
    let wake: (() => void) | null = null;
    // end closes the port, and gives the error to who waits: for the answer or the body
    const end = (err?: unknown) => {
      if (ended) return;
      ended = true;
      signal.removeEventListener("abort", abort);
      forget?.();
      port.close();
      if (err) (control ? control.error(err) : reject(err));
      wake?.();
    };
    const abort = () => { port.postMessage(null); end(signal.reason); };
    const failed = (why: string) => end(new TypeError(`fetch ${url}: ${why}`));
    signal.addEventListener("abort", abort);

    const stream = () => new ReadableStream<Uint8Array<ArrayBuffer>>({
      start(c) { control = c; },
      async pull() {
        if (!waiting.length) await new Promise<void>((r) => { wake = r; });
        wake = null;
        if (ended) return;
        const chunk = waiting.shift();
        if (chunk) {
          control!.enqueue(chunk);
          port.postMessage("more"); // Go sends only so many ahead
        } else {
          control!.close();
          end();
        }
      },
      cancel() { port.postMessage(null); end(); },
    }, { highWaterMark: 0 });

    port.onmessage = ({ data }) => {
      if (ended) return;
      if (data?.error) return failed(data.error);
      if (control) { waiting.push(data); wake?.(); return; }
      const empty = NULL_BODY.includes(data.status) || request.method === "HEAD";
      const res = new Response(empty ? null : stream(), { status: data.status, statusText: data.statusText, headers: data.headers });
      if (empty) end();
      resolve(Object.defineProperty(res, "url", { value: url })); // the constructor does not take it
    };
    const forget = send(request, port2, () => failed("the control plane is gone"));
  });
}
