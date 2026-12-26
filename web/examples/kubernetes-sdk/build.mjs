// Bundles main.js with the official Kubernetes client for the browser. The client is
// made for Node.js: node/ has what it needs of it, and node/bundler.mjs the settings.
// vite.config.js is the same for Vite.
//
// dist/ is the whole page then. TABERNETES=<dir> takes the package from there and
// not from node_modules (.build/npm of "mise run npm").
import fs from "node:fs";
import path from "node:path";
import { build } from "esbuild";
import { alias, globals } from "./node/bundler.mjs";

const dir = import.meta.dirname;
const dist = path.join(dir, "dist");
const tabernetes = path.resolve(process.env.TABERNETES ?? path.join(dir, "node_modules/@jkroepke/tabernetes"));

fs.rmSync(dist, { recursive: true, force: true });
fs.cpSync(path.join(tabernetes, "assets"), path.join(dist, "tabernetes"), { recursive: true });
fs.copyFileSync(path.join(dir, "index.html"), path.join(dist, "index.html"));
await build({
  absWorkingDir: dir,
  entryPoints: ["main.js"],
  outdir: dist,
  bundle: true,
  minify: true,
  format: "esm",
  target: "es2022",
  inject: [globals],
  alias: { "@jkroepke/tabernetes": tabernetes, ...alias },
});
