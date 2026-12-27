// licenses.mjs writes THIRD-PARTY-LICENSES.txt: the license texts of
// everything that the files of dist/ are built from (THIRD-PARTY.md says
// what and where the source is).
//
//   node licenses.mjs <out.txt> <go licenses> <dist/vm> <esbuild metafile>...
//
// The Go part comes from k8s/build.sh (<binary>.licenses), the kernel part
// from wasmkernel/Dockerfile (licenses/ in dist/vm), the npm packages are the
// ones that esbuild put into a bundle, and ../licenses holds the texts of
// what the packages and the VM carry inside without a license file of their
// own.
import fs from "node:fs";
import path from "node:path";

const [out, goLicenses, vmDir, ...metafiles] = process.argv.slice(2);
const here = path.dirname(new URL(import.meta.url).pathname);
const line = "=".repeat(80);
const parts = [];
const section = (title, text) => parts.push(`${line}\n${title}\n${line}\n\n${text.trimEnd()}\n\n`);
const read = (f) => fs.readFileSync(f, "utf8");

parts.push(`Tabernetes bundles the third-party software below. THIRD-PARTY.md lists
the parts, their licenses and where to get their source.

`);
section("Tabernetes", read(path.join(here, "../LICENSE")));

// npm packages in the bundles
const packages = new Set();
for (const f of metafiles) {
  for (const input of Object.keys(JSON.parse(read(f)).inputs)) {
    const m = input.match(/node_modules\/((?:@[^/]+\/)?[^/]+)\//);
    if (m) packages.add(m[1]);
  }
}
for (const name of [...packages].sort()) {
  const dir = path.join(here, "node_modules", name);
  const pkg = JSON.parse(read(path.join(dir, "package.json")));
  const files = fs.readdirSync(dir).filter((f) => /^(licen[cs]e|copying|notice)/i.test(f)).sort().map((f) => path.join(dir, f));
  const own = path.join(here, "../licenses", `${name}.txt`); // the package names its license, but has no file of it
  if (!files.length && fs.existsSync(own)) files.push(own);
  if (!files.length) throw new Error(`licenses.mjs: no license file in the npm package ${name}`);
  section(`npm package ${name} ${pkg.version} (${pkg.license})`, files.map(read).join("\n"));
}

// Inside the packages and the VM, without a license file of their own.
const extra = [
  ["loglevel.txt", "loglevel (in the bundle of @mlc-ai/web-llm)"],
  ["musl.txt", "musl libc (static in vm/init)"],
  ["zig.txt", "Zig compiler-rt (static in vm/init)"],
  ["rust.txt", "core and compiler_builtins of Rust (in vm/a64-cpu.wasm, MIT of its MIT OR Apache-2.0)"],
  ["v86.txt", "v86 (the TCP/IP and HTTP code of the pod network in vmworker.js is made from its network adapter)"],
];
for (const [file, title] of extra) section(title, read(path.join(here, "../licenses", file)));

const linux = read(path.join(vmDir, "licenses/linux-version.txt")).trim();
section(`Linux ${linux} (vm/vmlinux.wasm)`, read(path.join(vmDir, "licenses/linux.txt")));

parts.push(read(goLicenses));
fs.writeFileSync(out, parts.join(""));
