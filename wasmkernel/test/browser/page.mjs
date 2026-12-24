#!/usr/bin/env node
// Serves the real page of tabernetes for the tests of the pod runtimes (check.cjs,
// firstpod.cjs): dist/ of a build, a page with the terminal, and a stand-in for the registry
// mirror (Docker Hub with CORS headers).
//
//   /?runtime=wasm     the page with data-pod-runtime="wasm" (else v86)
//   /v2/...            Docker Hub through curl, with CORS; what it sent is kept in CACHE
//
// DIST    dist/ of `mise run build` with `mise run wasmkernel` (default: ../../../dist)
// CACHE   directory for manifests and blobs (default: $TMPDIR/tabernetes-registry)
// PORT    default 8079
// DELAY   ms that every request of the registry waits (a slow link)
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";

const env = process.env;
const dist = path.resolve(env.DIST ?? path.join(import.meta.dirname, "../../../dist"));
const cache = path.resolve(env.CACHE ?? path.join(os.tmpdir(), "tabernetes-registry"));
const delay = Number(env.DELAY ?? 0);
fs.mkdirSync(cache, { recursive: true });
const types = { ".js": "text/javascript", ".mjs": "text/javascript", ".html": "text/html", ".wasm": "application/wasm", ".css": "text/css", ".json": "application/json" };
const ACCEPT = "application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json";

const page = (runtime) => `<!doctype html>
<meta charset="utf-8">
<title>tabernetes</title>
<body style="margin:0;background:#000">
<div id="tabernetes" style="height:95vh"
  data-wasm="tabernetes.wasm.zst" data-size="${wasmSize()}"
  data-worker="unzstd.js" data-cluster="cluster.js" data-gpu-worker="gpuworker.js" data-vm-worker="vmworker.js"
  data-vm-wasm="v86.wasm" data-vm-kernel="vm/vmlinux" data-vm-init="vm/init"
  ${fs.existsSync(path.join(dist, "jit.bin")) ? 'data-vm-jit="jit.bin"' : ""} ${fs.existsSync(path.join(dist, "vmstate.bin")) ? 'data-vm-state="vmstate.bin"' : ""}
  ${runtime === "wasm" ? 'data-pod-runtime="wasm" data-pod-vm="wasm/wasmvm.js" data-pod-kernel="wasm/vmlinux.wasm" data-pod-cpu="wasm/a64-cpu.wasm" data-pod-init="wasm/init"' : ""}
  data-registry="/" data-hostname="test"></div>
<div id="tabernetes-status"></div>
<link rel="stylesheet" href="xterm.css">
<script type="module" src="tabernetes.js"></script>
`;

// the size of the unpacked binary, for the progress: unknown is fine
const wasmSize = () => 0;

// --- the registry: one curl per blob or manifest that is not in the cache ---
const tokens = new Map(); // repo -> {token, until}
function token(repo) {
  const t = tokens.get(repo);
  if (t && t.until > Date.now()) return t.token;
  const out = execFileSync("curl", ["-fsS", "-m", "30", `https://auth.docker.io/token?service=registry.docker.io&scope=repository:${repo}:pull`]);
  const tok = JSON.parse(out).token;
  tokens.set(repo, { token: tok, until: Date.now() + 240000 });
  return tok;
}
const fetching = new Map(); // cache file -> promise
function upstream(repo, kind, ref, file) {
  if (!fetching.has(file)) {
    fetching.set(file, new Promise((resolve) => {
      const part = `${file}.${process.pid}.part`;
      const c = spawn("curl", ["-sSL", "-m", "600", "-o", part, "-D", part + ".h", "-w", "%{http_code}", "-H", `Authorization: Bearer ${token(repo)}`, "-H", `Accept: ${ACCEPT}`,
        `https://registry-1.docker.io/v2/${repo}/${kind}/${ref}`]);
      let code = "";
      c.stdout.on("data", (d) => (code += d));
      c.on("close", () => {
        const headers = fs.existsSync(part + ".h") ? fs.readFileSync(part + ".h", "utf8") : "";
        fs.rmSync(part + ".h", { force: true });
        if (code.trim() !== "200") { fs.rmSync(part, { force: true }); resolve({ status: Number(code) || 502 }); return; }
        // the headers of the last answer (after redirects)
        const last = headers.split(/\r?\n\r?\n/).filter(Boolean).pop() ?? "";
        const h = (n) => last.match(new RegExp(`^${n}:\\s*(.*)$`, "im"))?.[1].trim();
        fs.writeFileSync(file + ".json", JSON.stringify({ type: h("content-type"), digest: h("docker-content-digest") }));
        fs.renameSync(part, file);
        resolve({ status: 200 });
      });
    }).finally(() => fetching.delete(file)));
  }
  return fetching.get(file);
}

async function registry(q, s, u) {
  const cors = { "access-control-allow-origin": "*", "access-control-expose-headers": "Docker-Content-Digest" };
  const m = u.match(/^\/v2\/(.+)\/(manifests|blobs)\/([^/]+)$/);
  if (!m) { s.writeHead(404, cors); return s.end(); }
  const [, repo, kind, ref] = m;
  if (delay) await new Promise((r) => setTimeout(r, delay));
  // a digest never changes; a tag is asked again after a minute
  const file = path.join(cache, encodeURIComponent(`${repo}:${kind}:${ref}`));
  const fresh = fs.existsSync(file) && (ref.startsWith("sha256:") || Date.now() - fs.statSync(file).mtimeMs < 60000 || env.OFFLINE);
  if (!fresh) {
    const r = await upstream(repo, kind, ref, file);
    if (r.status !== 200 && !fs.existsSync(file)) { s.writeHead(r.status, cors); return s.end(); }
  }
  const meta = JSON.parse(fs.readFileSync(file + ".json", "utf8"));
  s.writeHead(200, { ...cors, "content-type": meta.type || "application/octet-stream", "content-length": fs.statSync(file).size, ...(meta.digest ? { "docker-content-digest": meta.digest } : {}) });
  if (q.method === "HEAD") return s.end();
  fs.createReadStream(file).pipe(s);
}

http.createServer((q, s) => {
  const url = new URL(q.url, "http://x");
  const u = decodeURIComponent(url.pathname);
  if (u.startsWith("/v2/")) { registry(q, s, u).catch((e) => { console.error(e); s.writeHead(502); s.end(); }); return; }
  if (u === "/") { s.writeHead(200, { "content-type": "text/html" }); return s.end(page(url.searchParams.get("runtime"))); }
  // the service worker of "proxy <port>", where the page of the blog has it
  const p = path.join(dist, u === "/tabernetes-proxy/sw.js" ? "proxy-sw.js" : u);
  if (!p.startsWith(dist)) { s.writeHead(403); return s.end(); }
  fs.stat(p, (e, st) => {
    if (e || !st.isFile()) { s.writeHead(404); return s.end(); }
    s.writeHead(200, { "content-type": types[path.extname(p)] || "application/octet-stream", "content-length": st.size });
    fs.createReadStream(p).pipe(s);
  });
}).listen(Number(env.PORT || 8079), "127.0.0.1", () => console.log("listening"));
