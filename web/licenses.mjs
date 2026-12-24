// licenses.mjs writes THIRD-PARTY-LICENSES.txt: the license texts of
// everything that the files of dist/ are built from (THIRD-PARTY.md says
// what and where the source is).
//
//   node licenses.mjs <out.txt> <go licenses> <dist/vm> <dist/wasm> <esbuild metafile>...
//
// The Go part comes from k8s/build.sh (<binary>.licenses), the kernel part
// from vm/Dockerfile and wasmkernel/Dockerfile (licenses/ in dist/vm and
// dist/wasm), the npm packages are the ones that esbuild put into a bundle,
// and ../licenses holds the texts of what the
// packages and the VM carry inside without a license file of their own.
import fs from "node:fs";
import path from "node:path";

const [out, goLicenses, vmDir, wasmDir, ...metafiles] = process.argv.slice(2);
const here = path.dirname(new URL(import.meta.url).pathname);
const line = "=".repeat(80);
const parts = [];
const section = (title, text) => parts.push(`${line}\n${title}\n${line}\n\n${text.trimEnd()}\n\n`);
const read = (f) => fs.readFileSync(f, "utf8");

parts.push(`Tabernetes bundles the third-party software below. THIRD-PARTY.md lists
the parts, their licenses and where to get their source.

`);
section("Tabernetes", read(path.join(here, "../LICENSE")));

// npm packages in the bundles, and v86.wasm, which is copied from the v86 package.
const packages = new Set(["v86"]);
for (const f of metafiles) {
  for (const input of Object.keys(JSON.parse(read(f)).inputs)) {
    const m = input.match(/node_modules\/((?:@[^/]+\/)?[^/]+)\//);
    if (m) packages.add(m[1]);
  }
}
for (const name of [...packages].sort()) {
  const dir = path.join(here, "node_modules", name);
  const pkg = JSON.parse(read(path.join(dir, "package.json")));
  const files = fs.readdirSync(dir).filter((f) => /^(licen[cs]e|copying|notice)/i.test(f)).sort();
  if (!files.length) throw new Error(`licenses.mjs: no license file in the npm package ${name}`);
  section(`npm package ${name} ${pkg.version} (${pkg.license})`, files.map((f) => read(path.join(dir, f))).join("\n"));
}

// Inside the packages and the VM, without a license file of their own.
const extra = [
  ["softfloat.txt", "Berkeley SoftFloat 3e (in v86.wasm)"],
  ["zstd.txt", "Zstandard decoder (in v86.wasm, BSD-3-Clause of its BSD OR GPL-2.0)"],
  ["loglevel.txt", "loglevel (in the bundle of @mlc-ai/web-llm)"],
  ["musl.txt", "musl libc (static in vm/init and wasm/init)"],
  ["zig.txt", "Zig compiler-rt (static in vm/init and wasm/init)"],
  ["rust.txt", "core and compiler_builtins of Rust (in wasm/a64-cpu.wasm, MIT of its MIT OR Apache-2.0)"],
];
for (const [file, title] of extra) section(title, read(path.join(here, "../licenses", file)));

const linux = (dir) => read(path.join(dir, "licenses/linux-version.txt")).trim();
section(`Linux ${linux(vmDir)} (vm/vmlinux, and the kernel in vmstate.bin and jit.bin) and ${linux(wasmDir)} (wasm/vmlinux.wasm)`,
  read(path.join(vmDir, "licenses/linux.txt")));

parts.push(read(goLicenses));
fs.writeFileSync(out, parts.join(""));
