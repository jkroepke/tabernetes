// node strip.mjs <file.wasm>...
//
// Takes the names of the functions out of the Wasm files of the pods in dist/vm, in place: a page
// downloads 5-8 % less, and the code stays byte for byte the same. The files in wasmkernel/dist
// keep them, for profiles (test/browser/prof.cjs).
import fs from "node:fs";
import { HEADER, custom, section, sections } from "../k8s/wasmbin.mjs";

for (const file of process.argv.slice(2)) {
  const keep = sections(fs.readFileSync(file)).filter((s) => s.name !== "name");
  fs.writeFileSync(file, Buffer.concat([HEADER, ...keep.map((s) => (s.id === 0 ? custom(s.name, s.body) : section(s.id, s.body)))]));
}
