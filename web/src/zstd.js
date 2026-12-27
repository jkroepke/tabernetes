// zstddec is the zstd C library compiled to WebAssembly, 2.5 (a large frame) to 5 times (a stream)
// as fast as fzstd, which is plain JavaScript.
import { ZSTDDecoder } from "zstddec/stream";

let zstd = null; // the promise of the decoder
let lib = null; // what its WebAssembly module exports

class Decoder extends ZSTDDecoder {
  _init(result) {
    super._init(result);
    lib = result.instance.exports;
  }
}

export function loadZstd() {
  return zstd ??= (async () => {
    const z = new Decoder();
    // init() loads the WebAssembly with fetch() of a data: URL. The Content-Security-Policy of the
    // page (connect-src) may forbid that, so it gets a fetch() that decodes the URL.
    const { fetch } = globalThis;
    globalThis.fetch = async (url) => new Response(Uint8Array.from(atob(url.slice(url.indexOf(",") + 1)), (c) => c.charCodeAt(0)));
    let loaded;
    try { loaded = z.init(); } finally { globalThis.fetch = fetch; }
    await loaded;
    return z;
  })();
}

// unpackFrame unpacks one frame of tabernetes.wasm.zst. The header of the frame
// has the unpacked size (k8s/pack.mjs).
export async function unpackFrame(frame) {
  return (await loadZstd()).decode(frame);
}

/**
 * Unpacks a stream while it comes, for the layers of images (the option zstd of openStore).
 * @param {AsyncIterable<Uint8Array>} chunks
 * @param {(chunk: Uint8Array) => void} write gets a piece in memory that is used again after the call
 */
export async function unpackStream(chunks, write) {
  await loadZstd();
  const { memory } = lib;
  const inSize = lib.ZSTD_DStreamInSize();
  const outSize = lib.ZSTD_DStreamOutSize();
  const ctx = lib.ZSTD_createDCtx();
  // ZSTD_inBuffer and ZSTD_outBuffer (the address, the size and how far it is), then the buffers
  const io = lib.malloc(24 + inSize + outSize);
  const [src, dst] = [io + 24, io + 24 + inSize];
  let left = 1; // 0 at the end of a frame
  const step = (piece) => {
    new Uint8Array(memory.buffer).set(piece, src);
    for (let read = 0, full = false; read < piece.length || (full && left);) {
      new Uint32Array(memory.buffer, io, 6).set([src, piece.length, read, dst, outSize, 0]);
      left = lib.ZSTD_decompressStream(ctx, io + 12, io);
      if (left < 0) throw new Error(`zstd: the data is corrupt (error ${-left} of the decoder)`);
      const at = new Uint32Array(memory.buffer, io, 6); // again: the memory may have grown
      read = at[2];
      full = at[5] === outSize;
      if (at[5]) write(new Uint8Array(memory.buffer, dst, at[5]));
    }
  };
  try {
    for await (const chunk of chunks) {
      for (let i = 0; i < chunk.length; i += inSize) step(chunk.subarray(i, i + inSize));
    }
    if (left) throw new Error("zstd: the data ends too early");
  } finally {
    lib.free(io);
    lib.ZSTD_freeDCtx(ctx);
  }
}
