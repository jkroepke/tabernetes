// Web Worker: unpacks one zstd frame of tabernetes.wasm.zst per message. The page
// runs a few of these, so the frames unpack in parallel and off the main
// thread while the rest of the binary still downloads. A Blob is a piece of a
// hibernated control plane, with gzip (hibernate.ts).
import { unpack } from "./hibernate.ts";
import { loadZstd, unpackFrame } from "./zstd.ts";

loadZstd().catch(() => {}); // before the first frame is there; the messages get the error

// The messages are answered in order.
let last = Promise.resolve();
onmessage = ({ data }) => { last = last.then(() => answer(data)); };

async function answer(data: Blob | Uint8Array) {
  try {
    const out = data instanceof Blob ? await unpack(data) : await unpackFrame(data);
    // @ts-expect-error: the postMessage of a window has other parameters
    postMessage({ out }, [out.buffer]);
  } catch (e) {
    postMessage({ error: `unpacking: ${(e as Error | undefined)?.message || e}` });
  }
}
