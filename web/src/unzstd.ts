// Web Worker: unpacks one zstd frame of tabernetes.wasm.zst per message. The page
// runs a few of these, so the frames unpack in parallel and off the main
// thread while the rest of the binary still downloads.
import { loadZstd, unpackFrame } from "./zstd.ts";

loadZstd().catch(() => {}); // before the first frame is there; the messages get the error

// The messages are answered in order: each one waits for the same promise,
// then unpacks without a pause.
onmessage = async ({ data }) => {
  try {
    const out = await unpackFrame(data);
    // @ts-expect-error: the postMessage of a window has other parameters
    postMessage({ out }, [out.buffer]);
  } catch (e) {
    postMessage({ error: `zstd: ${(e as Error | undefined)?.message || e}` });
  }
};
