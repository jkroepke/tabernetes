// zstddec is the zstd C library compiled to WebAssembly. It unpacks the
// binary about 2.5 times faster than fzstd, which is plain JavaScript.
import { ZSTDDecoder } from "zstddec";

// zstddec loads its WebAssembly with fetch() of a data: URL. The
// Content-Security-Policy of the page (connect-src) may forbid that, so
// such URLs are decoded here instead.
const fetchURL = globalThis.fetch;
globalThis.fetch = (url, ...rest) => {
  if (typeof url === "string" && url.startsWith("data:")) {
    const b64 = url.slice(url.indexOf(",") + 1);
    return Promise.resolve(new Response(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)), { headers: { "Content-Type": "application/wasm" } }));
  }
  return fetchURL(url, ...rest);
};

let zstd = null;

export function loadZstd() {
  return zstd ??= (async () => {
    const z = new ZSTDDecoder();
    await z.init();
    return z;
  })();
}

// unpackFrame unpacks one frame of tabernetes.wasm.zst. The header of the frame
// has the unpacked size (k8s/pack.mjs).
export async function unpackFrame(frame) {
  return (await loadZstd()).decode(frame);
}
