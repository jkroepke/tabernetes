#!/usr/bin/env node
// Serves the real page of tabernetes for the tests of the pods (check.cjs,
// firstpod.cjs): dist/ of a build, a page with the terminal, and a stand-in for the registry
// mirror (Docker Hub with CORS headers).
//
//   /                  the page; /?old: as in a browser without JavaScript Promise Integration,
//                      /?noframe: its policy forbids frames (ctab/isolated.ts), /?nomirror: without a mirror,
//                      /?extension=<value>: the option extension
//   /npm               the page with the npm package (open.cjs), if NPM has one
//   /v2/...            Docker Hub through curl, with CORS; what it sent is kept in CACHE
//                      and not asked again (REFRESH=1: tags are)
//
// DIST    dist/ of `mise run build` (default: ../dist)
// CACHE   directory for manifests and blobs (default: $TMPDIR/tabernetes-registry)
// PORT    default 8079
// NPM     the unpacked npm package (default: ../.build/npm of `mise run npm`)
// FRAMES_PORT   the other origin of its option frames (default 8078)
// OUTSIDE_PORT  80: the same server there too, for pods that fetch http://<x>.localhost/outside
// REGISTRY  a pull-through mirror that needs no token (default: Docker Hub)
// INDEXER URL of the index of backend/ for docker.io (its mirror asks this server): the page starts pods with parts of an image
// REGISTRIES  more registries that need no token, for example registry.k8s.io,quay.io
// BACKEND URL of backend/, with the token as its fragment: the page has the option backend and no other mirror
// MIRROR  URL of the Worker in contrib/cloudflare/: the images come from there. With INDEXER, pods start with parts of an image
// RATE    MB/s of all blobs together, the ranges and the indexes too (default: no limit)
// LINK    1: the files of the page have the same link as the blobs
// ISOLATED 1: the page is cross-origin isolated by its own headers
// GITHUB_API_TOKEN  git clone asks the API of GitHub through this server, with this login: without one, GitHub
//         answers 60 requests per hour and address, and the machines of GitHub Actions share theirs
// DELAY   ms that every request of the registry waits (a slow link)
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { Readable } from "node:stream";
import { spawn, execFileSync } from "node:child_process";

const env = process.env;
const githubToken = env.GITHUB_API_TOKEN;
delete env.GITHUB_API_TOKEN; // not for the programs that this one starts
const dist = path.resolve(env.DIST ?? path.join(import.meta.dirname, "../dist"));
const cache = path.resolve(env.CACHE ?? path.join(os.tmpdir(), "tabernetes-registry"));
const delay = Number(env.DELAY ?? 0);
const registries = (env.REGISTRIES ?? "").split(",").filter(Boolean);
const rate = Number(env.RATE ?? 0) * 1000; // bytes per ms
let sent = 0; // when the link is free again
async function* limited(stream) {
  for await (const chunk of stream) {
    sent = Math.max(sent, performance.now()) + chunk.length / rate;
    const wait = sent - performance.now();
    if (wait > 5) await new Promise((r) => setTimeout(r, wait));
    yield chunk;
  }
}
// The body goes to the response s, and both end when one does: a page may have enough of it.
function pipe(body, s, slow) {
  const from = slow ? Readable.from(limited(body)) : body;
  s.on("close", () => { body.destroy(); from.destroy(); });
  from.on("error", () => s.destroy()).pipe(s);
}
fs.mkdirSync(cache, { recursive: true });
const types = { ".js": "text/javascript", ".mjs": "text/javascript", ".html": "text/html", ".wasm": "application/wasm", ".css": "text/css", ".json": "application/json" };
const ACCEPT = "application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json";

// ?old: a browser without JSPI, ?phone: one whose main pointer is a finger, ?noframe: no frames,
// ?data: the URLs in data-* attributes, the old way to configure tabernetes.js, ?api: without a terminal,
// ?own: without a shared worker, ?images=node,mirrors&broken=<registry>: the ways to the images in that order, and a mirror of a registry that answers nothing,
// ?down=<registry>: such a mirror before the others, which still have that registry
const page = (query) => `<!doctype html>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${query.has("noframe") ? '<meta http-equiv="Content-Security-Policy" content="frame-src \'none\'">' : ""}
<title>tabernetes</title>
<body style="margin:0;background:#000">
<div id="tabernetes" style="height:95vh"${query.has("data") ? dataAttributes() : ""}></div>
<div id="tabernetes-status"></div>
<link rel="stylesheet" href="xterm.css">
${query.has("old") ? "<script>delete WebAssembly.Suspending</script>" : ""}
${query.has("phone") ? '<script>{ const media = matchMedia; globalThis.matchMedia = (q) => media(q.replace("(pointer: coarse)", "all")); }</script>' : ""}
<script type="module">
import * as tabernetes from "./tabernetes.js";
// (releases before v3 have no findExtension, and the benchmark opens them, too)
const { createCluster, createNode, findExtension, invited } = tabernetes;
const options = {
  terminal: ${query.has("api") ? "undefined" : 'document.getElementById("tabernetes")'},
  assets: "/", css: false, ${env.BACKEND || query.has("nomirror") ? "" : env.MIRROR ? `outgoing: ${JSON.stringify({ images: [{ url: env.MIRROR }, "extension", "node"] })},` : waysTo({ ...mirrors(), ...(query.has("broken") && { [query.get("broken")]: "http://127.0.0.1:1" }) }, query.get("images"), query.get("down"))} hostname: "test", links: true, proxy: {}, backend: ${JSON.stringify(backend())},
  status: document.getElementById("tabernetes-status"), onNodes: (nodes) => { globalThis.lastNodes = nodes; },
  onProgress: (p) => { globalThis.firstProgress ??= p; globalThis.lastProgress = p; }, onStop: (how) => { globalThis.lastStop = how; },
  ${query.has("own") ? "sharedWorker: false," : ""}
};
globalThis.options = options;
globalThis.findExtension = findExtension;
if (!${query.has("data")}) globalThis.cluster = (invited() ? createNode : createCluster)(options);
</script>
`;
const dataAttributes = () => `
  data-wasm="tabernetes.wasm.zst" data-size="0"
  data-worker="unzstd.js" data-cluster="cluster.js" data-gpu-worker="gpuworker.js" data-vm-worker="vmworker.js"
  data-vm-kernel="vm/vmlinux.wasm" data-vm-cpu="vm/a64-cpu.wasm" data-vm-init="vm/init" data-vm-node-kernel="vm/node/vmlinux.wasm"
  data-registry='${JSON.stringify(mirrors())}' data-hostname="test"`;

// The option for the mirrors. A build before v3 has another one (bench/ and update.cjs run these).
function waysTo(mirrors, images, down) {
  if (!fs.readFileSync(path.join(dist, "tabernetes.js"), "utf8").includes("outgoing.images")) return `registry: ${JSON.stringify(mirrors)},`;
  return `outgoing: ${JSON.stringify({ images: (images ?? "mirrors,extension,node").split(",").flatMap((way) => (way !== "mirrors" ? way : down ? [{ [down]: "http://127.0.0.1:1" }, mirrors] : mirrors)) })},`;
}

function backend() {
  const [url, token] = (env.BACKEND ?? "").split("#");
  if (env.MIRROR) return env.INDEXER && { url: new URL(env.INDEXER).origin, features: ["index"], registries: ["docker.io"] };
  return url && { url, token };
}
const mirrors = () => ({
  "docker.io": hubMirror(), "ghcr.io": `http://tabernetes:p%40ss@mirror.localhost:${env.PORT || 8079}/ghcr.io`,
  ...Object.fromEntries(registries.map((r) => [r, `http://127.0.0.1:${env.PORT || 8079}/x/${r}`])),
});
function hubMirror() {
  const url = env.OUTSIDE_PORT === "80" ? "http://hub.localhost/" : "/";
  return env.INDEXER ? { url, parts: url } : url;
}

const npm = path.resolve(env.NPM ?? path.join(import.meta.dirname, "../.build/npm"));
const framesPort = Number(env.FRAMES_PORT ?? 8078);
const npmPage = `<!doctype html>
<meta charset="utf-8">
<title>tabernetes npm</title>
<div id="terminal" style="height:40vh"></div>
<iframe id="app" style="width:90vw;height:40vh"></iframe>
<script type="module">
import { createCluster } from "/npm/index.js";
const frames = new URLSearchParams(location.search).get("frames");
globalThis.cluster = createCluster({ terminal: document.getElementById("terminal"), assets: "/npm/assets/", outgoing: { images: [{ "docker.io": location.origin }] }, frames: frames ?? undefined });
</script>
`;

// --- the registry: one curl per blob or manifest that is not in the cache ---
const hub = env.REGISTRY ?? "https://registry-1.docker.io";
// the node image of join --here is on ghcr.io
const GHCR = "jkroepke/tabernetes";
// x/<registry>/<repository>: one of REGISTRIES
const other = (repo) => registries.find((r) => repo.startsWith(`x/${r}/`));
const base = (repo) => (repo === GHCR ? "https://ghcr.io" : other(repo) ? `https://${other(repo)}` : hub);
const nameOf = (repo) => (other(repo) ? repo.slice(`x/${other(repo)}/`.length) : repo);
const tokens = new Map(); // repo -> {token, until}
function token(repo) {
  const t = tokens.get(repo);
  if (t && t.until > Date.now()) return t.token;
  const out = execFileSync("curl", ["-fsS", "-m", "30", repo === GHCR ? `https://ghcr.io/token?scope=repository:${repo}:pull` : `https://auth.docker.io/token?service=registry.docker.io&scope=repository:${repo}:pull`]);
  const tok = JSON.parse(out).token;
  tokens.set(repo, { token: tok, until: Date.now() + 240000 });
  return tok;
}
const fetching = new Map(); // cache file -> promise
function upstream(repo, kind, ref, file) {
  if (!fetching.has(file)) {
    fetching.set(file, new Promise((resolve) => {
      const part = `${file}.${process.pid}.part`;
      const c = spawn("curl", ["-sSL", "-m", "600", "-o", part, "-D", part + ".h", "-w", "%{http_code}", ...(other(repo) || env.REGISTRY && repo !== GHCR ? [] : ["-H", `Authorization: Bearer ${token(repo)}`]), "-H", `Accept: ${ACCEPT}`,
        `${base(repo)}/v2/${nameOf(repo)}/${kind}/${ref}`]);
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

// --- the API of GitHub, for git clone: the control plane asks this server, which has the token ---
const githubFetch = `{
  const { fetch } = globalThis, api = "https://api.github.com/";
  globalThis.fetch = (url, ...rest) => fetch(String(url).startsWith(api) ? location.origin + "/github/" + String(url).slice(api.length) : url, ...rest);
}
`;
async function github(q, s, url) {
  // only what git clone reads
  if (q.method !== "GET" || !/^\/github\/repos\/[\w.-]+\/[\w.-]+\/(commits|git\/trees)\/.+$/.test(url.pathname)) { s.writeHead(403); return s.end(); }
  const r = await fetch("https://api.github.com" + url.pathname.slice("/github".length) + url.search, { headers: { authorization: `Bearer ${githubToken}` } });
  const body = Buffer.from(await r.arrayBuffer());
  s.writeHead(r.status, Object.fromEntries(["content-type", "x-ratelimit-remaining", "x-ratelimit-reset"].filter((h) => r.headers.has(h)).map((h) => [h, r.headers.get(h)])));
  s.end(body);
}

async function registry(q, s, u) {
  const cors = { "access-control-allow-origin": "*", "access-control-expose-headers": "Docker-Content-Digest", "access-control-allow-headers": "Authorization, Accept, Range", "access-control-max-age": "7200" };
  if (q.method === "OPTIONS") { s.writeHead(204, cors); return s.end(); } // the Accept of a pull is too long for a request without a preflight
  const list = u.match(/^\/v2\/(.+)\/tags\/list$/)?.[1]; // helm looks for the newest version of a chart
  if (list) {
    const tags = execFileSync("curl", ["-fsS", "-m", "30", "-H", `Authorization: Bearer ${token(list)}`, `${base(list)}/v2/${list}/tags/list`]);
    s.writeHead(200, { ...cors, "content-type": "application/json" });
    return s.end(tags);
  }
  if (env.INDEXER && /\/index\/sha256:/.test(u)) {
    if (delay) await new Promise((r) => setTimeout(r, delay));
    const r = await fetch(env.INDEXER + u, { method: q.method, headers: { "sec-fetch-site": "same-origin", ...(q.headers.range ? { range: q.headers.range } : {}) }, ...(q.method === "POST" ? { body: q, duplex: "half" } : {}) });
    s.writeHead(r.status, { ...cors, ...Object.fromEntries(["content-type", "content-length", "content-range", "cache-control"].filter((h) => r.headers.has(h)).map((h) => [h, r.headers.get(h)])) });
    if (!r.body) return s.end();
    const body = Readable.fromWeb(r.body);
    return pipe(body, s, rate);
  }
  const m = u.match(/^\/v2\/(.+)\/(manifests|blobs)\/([^/]+)$/);
  if (!m) { s.writeHead(404, cors); return s.end(); }
  const [, repo, kind, ref] = m;
  // test/only-<architecture>: an image of one platform, made here (it has no layers)
  const one = repo.match(/^test\/only-(\w+)$/);
  if (one) {
    const config = JSON.stringify({ architecture: one[1], os: "linux", config: { Cmd: ["/true"] }, rootfs: { type: "layers", diff_ids: [] } });
    const digest = (text) => "sha256:" + crypto.createHash("sha256").update(text).digest("hex");
    const manifest = JSON.stringify({ schemaVersion: 2, mediaType: "application/vnd.oci.image.manifest.v1+json",
      config: { mediaType: "application/vnd.oci.image.config.v1+json", digest: digest(config), size: config.length }, layers: [] });
    const body = kind === "manifests" ? manifest : config;
    s.writeHead(200, { ...cors, "content-type": kind === "manifests" ? "application/vnd.oci.image.manifest.v1+json" : "application/octet-stream", "content-length": body.length, "docker-content-digest": digest(body) });
    return s.end(q.method === "HEAD" ? undefined : body);
  }
  if (delay) await new Promise((r) => setTimeout(r, delay));
  // A digest never changes. A tag is asked once too (REFRESH=1: every time): Docker Hub
  // limits the requests of a machine without an account.
  const file = path.join(cache, encodeURIComponent(`${repo}:${kind}:${ref}`));
  if (!fs.existsSync(file) || (env.REFRESH && !ref.startsWith("sha256:"))) {
    const r = await upstream(repo, kind, ref, file).catch((e) => ({ status: 502, error: e }));
    if (r.error) console.error(`registry: ${repo} ${ref}: ${String(r.error.stderr || r.error.message).trim()}`);
    if (r.status !== 200 && !fs.existsSync(file)) { s.writeHead(r.status, cors); return s.end(); }
  }
  const meta = JSON.parse(fs.readFileSync(file + ".json", "utf8"));
  const { size } = fs.statSync(file), range = q.headers.range?.match(/^bytes=(\d+)-(\d+)$/);
  const [start, end] = range ? [Number(range[1]), Math.min(Number(range[2]), size - 1)] : [0, size - 1];
  s.writeHead(range ? 206 : 200, { ...cors, "content-type": meta.type || "application/octet-stream", "content-length": end - start + 1,
    ...(range ? { "content-range": `bytes ${start}-${end}/${size}` } : {}), ...(meta.digest ? { "docker-content-digest": meta.digest } : {}) });
  if (q.method === "HEAD") return s.end();
  const body = fs.createReadStream(file, { start, end });
  pipe(body, s, rate);
}

const server = http.createServer((q, s) => {
  const url = new URL(q.url, "http://x");
  const u = decodeURIComponent(url.pathname);
  if (env.ISOLATED) {
    s.setHeader("cross-origin-opener-policy", "same-origin");
    s.setHeader("cross-origin-embedder-policy", "require-corp");
  }
  // a site outside the cluster for the pods: fetch() needs CORS
  if (u === "/outside") {
    s.writeHead(200, { "content-type": "text/plain", "access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "*" });
    // ?mib=<n>: that much data, for netbench.cjs
    const mib = Number(url.searchParams.get("mib"));
    if (!mib || q.method !== "GET") return s.end(q.method === "OPTIONS" ? "" : "outside-ok\n");
    const chunk = Buffer.alloc(1 << 20, "x");
    let left = mib;
    const more = () => { while (left-- > 0) if (!s.write(chunk)) return s.once("drain", more); s.end(); };
    return more();
  }
  if (u === "/v2/") { s.writeHead(200, { "access-control-allow-origin": "*" }); return s.end(); } // containerd of join --here asks
  // the mirror of ghcr.io: other paths, to see that a pull goes there, and the images of Docker Hub.
  // It has a login and another origin.
  if (u.startsWith("/ghcr.io/") && q.method !== "OPTIONS" && q.headers.authorization !== `Basic ${btoa("tabernetes:p@ss")}`) {
    s.writeHead(401, { "access-control-allow-origin": "*", "www-authenticate": "Basic" });
    return s.end();
  }
  const x = registries.find((r) => u.startsWith(`/x/${r}/v2/`));
  if (x) { registry(q, s, u.replace(`/x/${x}/v2/`, `/v2/x/${x}/`)).catch((e) => { console.error(e); s.writeHead(502); s.end(); }); return; }
  if (/^(\/ghcr\.io)?\/v2\//.test(u)) { registry(q, s, u.replace("/ghcr.io/", "/")).catch((e) => { console.error(e); s.writeHead(502); s.end(); }); return; }
  if (u === "/") { s.writeHead(200, { "content-type": "text/html" }); return s.end(page(url.searchParams)); }
  if (githubToken && u.startsWith("/github/")) { github(q, s, url).catch((e) => { console.error("github:", e.message); s.writeHead(502); s.end(); }); return; }
  if (githubToken && u === "/cluster.js") { s.writeHead(200, { "content-type": "text/javascript" }); return s.end(githubFetch + fs.readFileSync(path.join(dist, u), "utf8")); }
  if (u === "/npm") { s.writeHead(200, { "content-type": "text/html" }); return s.end(npmPage); }
  if (u.startsWith("/npm/")) return send(s, npm, u.slice(4));
  // the service worker of "proxy <port>", where the page of the blog has it
  send(s, dist, u === "/tabernetes-proxy/sw.js" ? "proxy-sw.js" : u);
});
function send(s, dir, u) {
  const p = path.join(dir, u);
  if (!p.startsWith(dir)) { s.writeHead(403); return s.end(); }
  fs.stat(p, (e, st) => {
    if (e || !st.isFile()) { s.writeHead(404); return s.end(); }
    s.writeHead(200, { "content-type": types[path.extname(p)] || "application/octet-stream", "content-length": st.size });
    const body = fs.createReadStream(p);
    pipe(body, s, rate && env.LINK);
  });
}
// what tabernetes-assets --frames writes: /ok/ for this page, /other/ for another one
const frames = path.join(cache, "frames");
if (fs.existsSync(path.join(npm, "assets/proxy-frame.html"))) {
  for (const [dir, parent] of [["ok", `http://127.0.0.1:${env.PORT || 8079}`], ["other", "https://other.example.com"]])
    execFileSync(process.execPath, [path.join(npm, "bin/tabernetes-assets.mjs"), "--frames", path.join(frames, dir), parent]);
  http.createServer((q, s) => send(s, frames, new URL(q.url, "http://x").pathname)).listen(framesPort);
}
server.listen(Number(env.PORT || 8079), "127.0.0.1", () => console.log("listening"));
// The pods reach the outside as HTTP on port 80 only; *.localhost is this machine for Chromium.
if (env.OUTSIDE_PORT) {
  http.createServer((q, s) => server.emit("request", q, s)).on("error", (e) => console.error("outside:", e.message)).listen(Number(env.OUTSIDE_PORT), "127.0.0.1");
}
