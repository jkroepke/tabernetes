import { zstdFrames } from "./wasm.ts";
import type { PartSink, PartSource } from "./types.ts";

// coldParts keeps the cold parts of the binary, packed (~15 MB), until they are
// loaded. The tab that downloads the binary adds each one once it is there.
// url: the file, for the parts that do not come. unpack unpacks a zstd frame.
export function coldParts(url: string, unpack: (frame: Uint8Array<ArrayBuffer>) => Promise<BufferSource>): PartSink & PartSource {
  const frames: (Uint8Array<ArrayBuffer> | null | undefined)[] = []; // of each part, null once it was taken
  let ended = false, wake = () => {};
  const again = async (n: number) => {
    const resp = await globalThis.caches?.match(url).catch(() => null) ?? await fetch(url);
    if (!resp.ok) throw new Error(`download failed: ${resp.status}`);
    let part = -1;
    for await (const { frame, last } of zstdFrames(resp.body!)) {
      if (part === n || (part >= 0 && frames[part] === undefined)) frames[part] = frame;
      if (last || part >= 0) part++;
    }
  };
  return {
    add(n, frame) { frames[n] = frame; wake(); },
    // end: the download is complete, or its tab is closed.
    end() { ended = true; wake(); },
    // take unpacks part n and forgets it. One call at a time.
    async take(n) {
      while (!frames[n] && !ended) await new Promise<void>((resolve) => { wake = resolve; });
      if (!frames[n]) await again(n);
      if (!frames[n]) throw new Error("the binary does not have it");
      const code = await unpack(frames[n]);
      frames[n] = null;
      return code;
    },
  };
}
