// node pack.mjs <in> <out.zst>
//
// Packs the kernel of the pods for the page, which unpacks it (kernelBytes in ctab/vm.ts). Hosts such as
// GitHub Pages only have gzip, and zstd is 18 % smaller. Level 22 takes 2 s.
import fs from "node:fs";
import zlib from "node:zlib";

const [from, to] = process.argv.slice(2), b = fs.readFileSync(from), c = zlib.constants;
// pledgedSrcSize: the size in the header, for web/src/zstd.ts
fs.writeFileSync(to, zlib.zstdCompressSync(b, { params: { [c.ZSTD_c_compressionLevel]: 22, [c.ZSTD_c_checksumFlag]: 1 }, pledgedSrcSize: b.length }));
