// packed: whether the file is compressed with zstd (vm/pack.mjs), which no browser unpacks itself.
export const packed = (url: string) => new URL(url, location.href).pathname.endsWith(".zst");
