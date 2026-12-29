// An image from a browser extension in place of a registry mirror. Its frame in the page gets one message on the port of
// the request, {registry, repository, kind, reference}. It answers {accepted: true} at once, and then {status, headers,
// body}, where body is a ReadableStream, or {error}. null: there is no extension.
//
// No Node.js API in here.
import { NoPort } from "./overport.ts";

// ms for the first bytes. The kubelet gives up on a pull without progress after a minute too.
const LATEST = 60000;
// ms for accepted. An extension that the user removed says nothing: Chromium has no event for the end of its port.
const ACCEPTED = 3000;

/** GET. path: manifests/<tag or digest> or blobs/<digest> */
export async function fetchFromExtension(connect: () => Promise<MessagePort | null>, registry: string, repository: string, path: string): Promise<Response> {
  const port = await connect();
  if (!port) throw new NoPort("there is no extension");
  const [kind, reference] = path.split("/");
  let t: ReturnType<typeof setTimeout>;
  const answer = await new Promise<{ status: number; headers: Record<string, string>; body: ReadableStream | null; error?: string } | null>((resolve, reject) => {
    t = setTimeout(() => reject(new NoPort("the extension is gone")), ACCEPTED);
    port.onmessage = ({ data }) => {
      if (!data?.accepted) { resolve(data); return; }
      clearTimeout(t);
      t = setTimeout(() => reject(new TypeError("the extension does not answer")), LATEST);
    };
    port.postMessage({ registry, repository, kind, reference });
  }).finally(() => { clearTimeout(t); port.close(); });
  if (!answer) throw new NoPort("there is no extension");
  if (answer.error) throw new TypeError(answer.error);
  const { body, status, headers } = answer;
  return Object.defineProperty(new Response(body, { status, headers }), "url", { value: `https://${registry}/v2/${repository}/${path}` }); // the constructor does not take it
}
