// mkimage.mjs <page url> <cache> <probe.arm64>: busybox plus /probe as test/probe:latest in the cache of page.mjs
import fs from "node:fs"; import path from "node:path"; import crypto from "node:crypto"; import { execFileSync } from "node:child_process"; import os from "node:os";
const [url, cache, probe] = process.argv.slice(2), sha = (b) => "sha256:" + crypto.createHash("sha256").update(b).digest("hex");
const get = async (kind, ref) => Buffer.from(await (await fetch(`${url}/v2/library/busybox/${kind}/${ref}`)).arrayBuffer());
const index = JSON.parse(await get("manifests", "latest")), m = index.manifests.find((x) => x.platform.architecture === "arm64" && x.platform.os === "linux");
const man = JSON.parse(await get("manifests", m.digest)), config = JSON.parse(await get("blobs", man.config.digest)), base = await get("blobs", man.layers[0].digest);
const put = (kind, ref, type, data) => { const f = path.join(cache, encodeURIComponent(`library/probe:${kind}:${ref}`)); fs.writeFileSync(f, data); fs.writeFileSync(f + ".json", JSON.stringify({ type, digest: sha(data) })); };
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "probe-")); fs.copyFileSync(probe, path.join(dir, "probe")); fs.chmodSync(path.join(dir, "probe"), 0o755);
const tar = execFileSync("tar", ["--owner=0", "--group=0", "--mtime=@0", "-C", dir, "-cf", "-", "probe"], { maxBuffer: 1 << 26 }), gz = execFileSync("gzip", ["-n"], { input: tar, maxBuffer: 1 << 26 });
config.rootfs.diff_ids.push(sha(tar)); delete config.history;
const cfg = Buffer.from(JSON.stringify(config)), OCI = "application/vnd.oci.image.";
const manifest = Buffer.from(JSON.stringify({ schemaVersion: 2, mediaType: OCI + "manifest.v1+json", config: { mediaType: OCI + "config.v1+json", digest: sha(cfg), size: cfg.length }, layers: [man.layers[0], { mediaType: OCI + "layer.v1.tar+gzip", digest: sha(gz), size: gz.length }] }));
const idx = Buffer.from(JSON.stringify({ schemaVersion: 2, mediaType: OCI + "index.v1+json", manifests: [{ mediaType: OCI + "manifest.v1+json", digest: sha(manifest), size: manifest.length, platform: { os: "linux", architecture: "arm64" } }] }));
put("blobs", man.layers[0].digest, "application/octet-stream", base); put("blobs", sha(gz), "application/octet-stream", gz); put("blobs", sha(cfg), "application/octet-stream", cfg);
put("manifests", sha(manifest), OCI + "manifest.v1+json", manifest); put("manifests", "latest", OCI + "index.v1+json", idx); put("manifests", sha(idx), OCI + "index.v1+json", idx);
console.log("ok", sha(manifest));
