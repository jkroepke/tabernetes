// fetch() over a MessagePort, for a registry mirror that the page reaches in another way than HTTP: in Tabernetes, over the
// data channel of a node (node/agent/mirror.go is the other side). A port is for one request. Its messages
// are ArrayBuffers:
//
//   here:  {url, headers} as JSON, then the number of bytes that were read, each as a uint32
//   there: HEAD with {status, headers} as JSON, DATA with bytes, END
//
// null ends it, also from there: without END before, the answer broke off.
//
// No Node.js API in here.
const HEAD = 1, END = 3; // DATA is 2
// Bytes that were read, before the other side learns of it. It sends up to 4 MiB ahead.
const STEP = 512 << 10;
// ms without a message while somebody waits: the way may end without a word. The kubelet gives up on a pull
// without progress after a minute too.
const QUIET = 60000;

/** There is no way to the mirror (now). */
export class NoPort extends Error {}

/** GET. connect opens the port, or gives null when there is no way. */
export async function fetchOver(connect: () => Promise<MessagePort | null>, url: string, headers: Record<string, string>): Promise<Response> {
  const port = await connect();
  if (!port) throw new NoPort("the node is gone");
  const waiting: Uint8Array<ArrayBuffer>[] = []; // messages that nobody has read yet
  let wake: (() => void) | null = null, gone = false, read = 0;
  port.onmessage = ({ data }: MessageEvent<ArrayBuffer | null>) => {
    if (data) waiting.push(new Uint8Array(data));
    else gone = true;
    wake?.();
  };
  const close = () => { gone = true; port.postMessage(null); port.close(); };
  const next = async () => {
    if (!waiting.length && !gone) {
      let t: ReturnType<typeof setTimeout>;
      await new Promise<void>((resolve) => { wake = resolve; t = setTimeout(resolve, QUIET); });
      clearTimeout(t!);
      wake = null;
    }
    const m = waiting.shift();
    if (m) return m;
    const why = gone ? "the connection to the node broke off" : "the node does not answer";
    close();
    throw new TypeError(why);
  };
  const send = (b: Uint8Array<ArrayBuffer>) => port.postMessage(b.buffer, [b.buffer]);

  send(new Uint8Array(new TextEncoder().encode(JSON.stringify({ url, headers }))));
  const head = await next();
  if (head[0] !== HEAD) { close(); throw new TypeError("the node sent no answer"); }
  const answer = JSON.parse(new TextDecoder().decode(head.subarray(1)));
  const respond = (body: ReadableStream | null) => Object.defineProperty(new Response(body, answer), "url", { value: url }); // the constructor does not take it
  if (answer.status !== 200) { close(); return respond(null); } // nobody reads the text of an error
  const body = new ReadableStream<Uint8Array<ArrayBuffer>>({
    async pull(c) {
      const m = await next();
      if (m[0] === END) { close(); c.close(); return; }
      c.enqueue(m.subarray(1));
      read += m.length - 1;
      if (read >= STEP) {
        const b = new Uint8Array(4);
        new DataView(b.buffer).setUint32(0, read);
        read = 0;
        send(b);
      }
    },
    cancel: close,
  }, { highWaterMark: 0 });
  return respond(body);
}
