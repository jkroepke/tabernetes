// HTTP of a pod to a site outside the cluster: a request on port 80 becomes a fetch() of the
// page, and its response goes back. So a site must allow it (CORS), and TLS is up to the
// browser. No Transfer-Encoding in requests.
//
// Made from src/browser/fetch_network.js of v86 (https://github.com/copy/v86): Copyright (c)
// 2012, The v86 contributors, BSD 2-Clause License, licenses/v86.txt.
//
// No Node.js API in here.

import type { TCPConnection } from "./tcpip.ts";
import type { Bytes } from "./types.ts";

/** The head of a request. */
interface Request { url: string; options: { method: string; headers: Headers; body?: Bytes }; length: number }

const enc = new TextEncoder(), dec = new TextDecoder();

function concat(a: Uint8Array, b: Uint8Array) {
  const c = new Uint8Array(a.length + b.length);
  c.set(a);
  c.set(b, a.length);
  return c;
}

function headerEnd(b: Uint8Array) {
  for (let i = b.indexOf(13); i >= 0; i = b.indexOf(13, i + 1)) {
    if (b[i + 1] === 10 && b[i + 2] === 13 && b[i + 3] === 10) return i;
  }
  return -1;
}

const head = (status: number, text: string, headers: Iterable<[string, string | number]>) => enc.encode([`HTTP/1.1 ${status} ${text}`, ...[...headers].map(([k, v]) => `${k}: ${v}`)].join("\r\n") + "\r\n\r\n");

function answer(c: TCPConnection, status: number, text: string, body: string) {
  const b = enc.encode(body);
  c.write(head(status, text, [["content-type", "text/plain"], ["content-length", b.length], ["connection", "close"]]));
  c.write(b);
  c.close();
}

/**
 * Serves the requests of a connection that the pod opened.
 */
export function serveHTTP(c: TCPConnection, net: { fetch: typeof fetch }) {
  let got = new Uint8Array(0), request: Request | null = null; // what came of the next head, or the head that came
  let body: Bytes | null = null, at = 0; // of request: it has the length that the head names
  const gone = new AbortController(); // the pod does not want the rest of an answer
  c.on("close", () => gone.abort());
  c.on("data", (d: Uint8Array) => {
    if (!request) {
      got = got.length ? concat(got, d) : d.slice();
      const end = headerEnd(got);
      if (end < 0) return;
      const lines = dec.decode(got.subarray(0, end)).split("\r\n");
      d = got.subarray(end + 4);
      got = new Uint8Array(0);
      try {
        request = parse(lines);
        body = new Uint8Array(request.length);
      } catch (e) {
        answer(c, 400, "Bad Request", `${(e as Error).message}\n`);
        return;
      }
      at = 0;
    }
    const part = d.subarray(0, body!.length - at);
    body!.set(part, at);
    at += part.length;
    if (at < body!.length) return;
    const { url, options } = request;
    if (options.method === "POST" || options.method === "PUT" || options.method === "PATCH") options.body = body!;
    request = body = null;
    void forward(c, net, url, { ...options, signal: gone.signal });
  });
}

// parse reads the head of a request.
function parse(lines: string[]): Request {
  const [method, path] = lines[0].split(" ");
  // an absolute URL: the pod takes us for a proxy
  const url = new URL(/^https?:/.test(path) ? path : `http://host${path}`);
  const headers = new Headers();
  for (const line of lines.slice(1)) {
    const m = line.match(/^([\w-]+):(.*)$/);
    if (!m) throw new Error(`invalid header in the request: ${line}`);
    const value = m[2].trim();
    if (m[1].toLowerCase() === "host") url.host = value;
    else if (value) headers.append(m[1], value);
  }
  // A page with HTTPS must not ask a site without it (mixed content).
  if (globalThis.location?.protocol === "https:") url.protocol = "https:";
  return { url: url.href, options: { method: method.toUpperCase(), headers }, length: Number(headers.get("content-length")) || 0 };
}

async function forward(c: TCPConnection, net: { fetch: typeof fetch }, url: string, options: Request["options"] & { signal: AbortSignal }) {
  let started = false;
  try {
    const r = await net.fetch(url, options);
    const headers = new Headers(r.headers);
    // the browser has unpacked the body, and it ends with the connection
    for (const h of ["content-encoding", "keep-alive", "content-length", "transfer-encoding"]) headers.delete(h);
    headers.set("connection", "close");
    c.write(head(r.status, r.statusText, headers));
    started = true;
    if (r.body) for (const reader = r.body.getReader(); ;) {
      const { done, value } = await reader.read();
      if (done) break;
      c.write(value);
      await c.room();
      if (options.signal.aborted) { await reader.cancel(); return; } // not every net.fetch knows the signal
    }
    c.close();
  } catch (e) {
    if (options.signal.aborted) return;
    console.warn(`tabernetes: ${url}:`, e);
    if (started) c.reset();
    else answer(c, 502, "Bad Gateway", `fetch() of the browser failed for ${url}: ${(e as Error | undefined)?.message || e}\n`);
  }
}
