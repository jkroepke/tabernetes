// zstddec is the zstd C library compiled to WebAssembly, 2.5 (a large frame) to 5 times (a stream)
// as fast as fzstd, which is plain JavaScript.
import { ZSTDDecoder } from "zstddec/stream";

// the calls of the C library that zstddec has inside
interface Lib {
  memory: WebAssembly.Memory;
  malloc(size: number): number;
  free(address: number): void;
  ZSTD_DStreamInSize(): number;
  ZSTD_DStreamOutSize(): number;
  ZSTD_createDCtx(): number;
  ZSTD_freeDCtx(ctx: number): void;
  ZSTD_decompressStream(ctx: number, out: number, input: number): number;
}

let zstd: Promise<Decoder> | null = null; // the promise of the decoder
let lib: Lib = null!; // what its WebAssembly module exports

class Decoder extends ZSTDDecoder {
  _init(result: WebAssembly.WebAssemblyInstantiatedSource) {
    super._init(result);
    lib = result.instance.exports as unknown as Lib;
  }
}

export function loadZstd() {
  return zstd ??= (async () => {
    const z = new Decoder();
    // init() loads the WebAssembly with fetch() of a data: URL. The Content-Security-Policy of the
    // page (connect-src) may forbid that, so it gets a fetch() that decodes the URL.
    const { fetch } = globalThis;
    globalThis.fetch = async (url) => new Response(Uint8Array.from(atob((url as string).slice((url as string).indexOf(",") + 1)), (c) => c.charCodeAt(0)));
    let loaded;
    try { loaded = z.init(); } finally { globalThis.fetch = fetch; }
    await loaded;
    return z;
  })();
}

// unpackFrame unpacks one frame of tabernetes.wasm.zst. The header of the frame
// has the unpacked size (k8s/pack.mjs).
export async function unpackFrame(frame: Uint8Array) {
  return (await loadZstd()).decode(frame) as Uint8Array<ArrayBuffer>;
}

/**
 * Unpacks a stream while it comes, for the layers of images (the option zstd of openStore).
 * write gets a piece in memory that is used again after the call.
 */
export async function unpackStream(chunks: AsyncIterable<Uint8Array>, write: (chunk: Uint8Array) => void) {
  await loadZstd();
  const { memory } = lib;
  const inSize = lib.ZSTD_DStreamInSize();
  const outSize = lib.ZSTD_DStreamOutSize();
  const ctx = lib.ZSTD_createDCtx();
  // ZSTD_inBuffer and ZSTD_outBuffer (the address, the size and how far it is), then the buffers
  const io = lib.malloc(24 + inSize + outSize);
  const [src, dst] = [io + 24, io + 24 + inSize];
  let left = 1; // 0 at the end of a frame
  const step = (piece: Uint8Array) => {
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
