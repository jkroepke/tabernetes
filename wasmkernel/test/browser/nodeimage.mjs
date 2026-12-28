#!/usr/bin/env node
// Puts a node image that was built here into the cache of page.mjs as jkroepke/tabernetes:latest, so
// that join --here runs the agent of this tree and not the one of the last release.
//
//   docker buildx build --platform linux/arm64 --output type=oci,tar=false,dest=<dir> ... node
//   node nodeimage.mjs <dir> <CACHE of page.mjs>
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const [dir, cache] = process.argv.slice(2), INDEX = "application/vnd.oci.image.index.v1+json";
const sha = (b) => "sha256:" + crypto.createHash("sha256").update(b).digest("hex");
const blob = (digest) => path.join(dir, "blobs/sha256", digest.replace("sha256:", ""));
const json = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
// as `upstream` of page.mjs writes them
function put(kind, ref, type, digest, data) {
  const file = path.join(cache, encodeURIComponent(`jkroepke/tabernetes:${kind}:${ref}`));
  fs.writeFileSync(file, data);
  fs.writeFileSync(file + ".json", JSON.stringify({ type, digest }));
}

fs.mkdirSync(cache, { recursive: true });
let image = json(path.join(dir, "index.json")).manifests[0];
if (/index|list/.test(image.mediaType)) image = json(blob(image.digest)).manifests.find((m) => m.platform?.architecture === "arm64");
const manifest = json(blob(image.digest));
for (const { digest } of [manifest.config, ...manifest.layers]) put("blobs", digest, "application/octet-stream", digest, fs.readFileSync(blob(digest)));
put("manifests", image.digest, image.mediaType, image.digest, fs.readFileSync(blob(image.digest)));
const index = JSON.stringify({ schemaVersion: 2, mediaType: INDEX, manifests: [{ mediaType: image.mediaType, digest: image.digest, size: image.size, platform: { os: "linux", architecture: "arm64" } }] });
for (const ref of ["latest", sha(index)]) put("manifests", ref, INDEX, sha(index), index);
console.log(`${image.digest}: ${manifest.layers.length} layers, ${(manifest.layers.reduce((n, l) => n + l.size, 0) / 1e6).toFixed(1)} MB`);
