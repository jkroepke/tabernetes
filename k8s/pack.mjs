// node pack.mjs <tabernetes.wasm> <dir of split.mjs> <tabernetes.wasm.zst>
//
// Packs the binaries of split.mjs into the file that the page downloads
// (web/src/wasm.ts). Node.js has zstd built in, and zstd is about 40 %
// smaller than gzip -9. Level 22 instead of 19 takes 8 s more and saves 1.3 % of
// the first binary. That one is in independent frames of 32 MiB
// (0.6 % larger than one frame): the page unpacks each frame in a worker as
// soon as it is downloaded, several in parallel. Each of the others is one
// frame. The file starts with a frame that zstd skips. It says where the
// others start, and the build of the binary (k8s/snapshot.mjs): the page knows it
// before it has compiled the binary.
import fs from "node:fs";
import { promisify } from "node:util";
import zlib from "node:zlib";

const [firstPath, coldDir, outPath, level = "22"] = process.argv.slice(2);
const FRAME = 32 << 20;
const c = zlib.constants;
const params = { [c.ZSTD_c_compressionLevel]: +level, [c.ZSTD_c_checksumFlag]: 1 };
const compress = promisify(zlib.zstdCompress); // on the threads of Node.js, several frames at once
// pledgedSrcSize: the size in the header, for zstd.js
const frame = (b) => compress(b, { params, pledgedSrcSize: b.length });
const wasm = fs.readFileSync(firstPath), start = [];
for (let i = 0; i < wasm.length; i += FRAME) start.push(frame(wasm.subarray(i, i + FRAME)));
const parts = fs.readdirSync(coldDir).map((_, i) => frame(fs.readFileSync(`${coldDir}/${i}.wasm`)));
const first = Buffer.concat(await Promise.all(start)), cold = await Promise.all(parts);
const [meta] = WebAssembly.Module.customSections(await WebAssembly.compile(wasm), "tabernetes.snapshot");
const build = Buffer.from(meta ? JSON.parse(Buffer.from(meta).toString()).build : "");
const index = Buffer.alloc(12 + build.length);
index.writeUInt32LE(0x184d2a50, 0); // the magic number of a skippable frame
index.writeUInt32LE(index.length - 8, 4); // its length
index.writeUInt32LE(index.length + first.length, 8);
build.copy(index, 12);
fs.writeFileSync(outPath, Buffer.concat([index, first, ...cold]));
const mb = (n) => (n / 1e6).toFixed(2);
console.log(`pack: ${mb(first.length)} MB to start with, ${mb(cold.reduce((n, b) => n + b.length, 0))} MB in ${cold.length} parts for later (${cold.map((b) => mb(b.length)).join(", ")})`);
