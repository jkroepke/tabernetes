#!/usr/bin/env node
// Serves the page of the pod benchmark: the checkout at /, and
//   /dist/    VM_DIST (vmlinux.wasm and a64-cpu.wasm of `mise run vm`)
//   /images/  IMAGES (test/pull.sh; the index of a layer is written beside its tar)
//   /init     INIT (the init of tabernetes)
//   /bin/     BIN (the test programs of test/setup.sh, for the workloads that bring one)
// PORT (default 8078). No headers for cross-origin isolation: GitHub Pages cannot send them. ISOLATE=1 sends them.
import http from "node:http";
import { stripTypeScriptTypes } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { loadImage } from "../image.mjs";

const env = process.env;
const root = path.resolve(import.meta.dirname, "../../..");
const dist = path.resolve(env.VM_DIST ?? path.join(root, "vm/dist"));
const types = { ".mjs": "text/javascript", ".ts": "text/javascript", ".js": "text/javascript", ".html": "text/html", ".wasm": "application/wasm", ".json": "application/json" };
// the index of every layer
for (const d of fs.readdirSync(env.IMAGES)) if (fs.existsSync(path.join(env.IMAGES, d, "manifest.json"))) loadImage(path.join(env.IMAGES, d));

http.createServer((q, s) => {
  const u = decodeURIComponent(q.url.split("?")[0]);
  let p;
  if (u.startsWith("/dist/")) p = path.join(dist, u.slice(6));
  else if (u.startsWith("/images/")) p = path.join(env.IMAGES, u.slice(8));
  else if (u === "/init") p = env.INIT;
  else if (u.startsWith("/bin/") && env.BIN) p = path.join(env.BIN, path.basename(u));
  else p = path.join(root, u);
  if (!path.resolve(p).startsWith(root) && !path.resolve(p).startsWith(dist) && !path.resolve(p).startsWith(path.resolve(env.IMAGES)) && p !== env.INIT && !(env.BIN && path.dirname(p) === path.resolve(env.BIN))) { s.writeHead(403); return s.end(); }
  fs.stat(p, (e, st) => {
    if (e || !st.isFile()) { s.writeHead(404); return s.end(); }
    s.writeHead(200, { ...(env.ISOLATE ? { "cross-origin-opener-policy": "same-origin", "cross-origin-embedder-policy": "require-corp" } : {}), "content-type": types[path.extname(p)] || "application/octet-stream", ...(p.endsWith(".ts") ? {} : { "content-length": st.size }) });
    if (p.endsWith(".ts")) s.end(stripTypeScriptTypes(fs.readFileSync(p, "utf8")));
    else fs.createReadStream(p).pipe(s);
  });
}).listen(Number(env.PORT || 8078), "127.0.0.1");
