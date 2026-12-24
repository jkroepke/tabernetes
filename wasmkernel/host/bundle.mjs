#!/usr/bin/env node
// Bundles what the host takes from jkroepke/v86 (v86-entry.mjs) into one module without the
// debug code: the sources import all of v86 for their types.
//   bundle.mjs <v86 checkout> <out file>          needs esbuild (NODE_PATH)
//   bundle.mjs <v86 checkout> <out file> <entry> <global> [metafile]
//       another entry that imports v86-entry.mjs, as a script that sets the global (the pod
//       runtime of the page, web/src/wasmvm.js: `mise run web`)
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const [v86arg, out, entry, globalName, metafile] = process.argv.slice(2);
const v86 = path.resolve(v86arg);
const esbuild = createRequire(path.join(process.cwd(), "x")).resolve("esbuild", { paths: (process.env.NODE_PATH ?? "").split(":").filter(Boolean) });
const { build } = await import(esbuild);
const result = await build({
  entryPoints: [entry ?? path.join(import.meta.dirname, "v86-entry.mjs")],
  bundle: true, outfile: out, metafile: true, logLevel: "error",
  ...(entry ? { format: "iife", globalName, minify: true, target: "es2022" } : { format: "esm", minifySyntax: true }),
  define: { DEBUG: "false" }, pure: ["dbg_log", "dbg_assert"],
  external: ["crypto", "fs", "perf_hooks", "node:*", "./capstone-x86.min.js", "./libwabt.cjs"],
  plugins: [{
    name: "v86",
    setup(b) {
      b.onResolve({ filter: /^V86\// }, (a) => ({ path: path.join(v86, a.path.slice(4)), sideEffects: false }));
      // a module of v86 that nothing is used of is left out
      b.onResolve({ filter: /^\./ }, (a) => {
        if (!a.importer.startsWith(v86)) return undefined;
        // debug tools that are not in the tree
        if (a.kind === "require-call") return { path: a.path, external: true };
        return { path: path.resolve(a.resolveDir, a.path), sideEffects: false };
      });
    },
  }],
});
if (metafile) fs.writeFileSync(metafile, JSON.stringify(result.metafile));
