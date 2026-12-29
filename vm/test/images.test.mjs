import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { Images, mirrorEndpoint, mirrorFor, parseRef } from "../api/images.ts";
import { layerFile } from "../api/layers.ts";

// Where the manifest of an image is asked for with the mirrors of a page.
function asked(registry, image) {
  const ref = parseRef(image), mirror = mirrorFor(registry, ref);
  if (!mirror) return undefined;
  const { url, repository = ref.repository } = mirrorEndpoint(mirror);
  return `${url}/v2/${repository}/manifests/${ref.reference}`;
}

test("an image comes from the mirror of its registry, or of one that has a copy of it", () => {
  const mirrors = { "docker.io": "https://me:secret@hub.example.com", "ghcr.io": { url: "https://ghcr.example.com", headers: { "X-Token": "a" } } };
  for (const [image, want] of [
    ["nginx", "https://hub.example.com/v2/library/nginx/manifests/latest"],
    ["public.ecr.aws/docker/library/redis:8", "https://hub.example.com/v2/library/redis/manifests/8"],
    ["mirror.gcr.io/library/redis:8", "https://hub.example.com/v2/library/redis/manifests/8"],
    ["reg.kyverno.io/kyverno/kyverno:v1", "https://ghcr.example.com/v2/kyverno/kyverno/manifests/v1"],
    ["public.ecr.aws/nginx/nginx:1", undefined],
    ["quay.io/a/b", undefined],
  ]) assert.equal(asked(mirrors, image), want, image);
  assert.equal(asked("https://hub.example.com", "mirror.gcr.io/library/redis:8"), "https://hub.example.com/v2/library/redis/manifests/8");
  assert.equal(asked({ ...mirrors, "public.ecr.aws": "https://ecr.example.com" }, "public.ecr.aws/docker/library/redis:8"),
    "https://ecr.example.com/v2/docker/library/redis/manifests/8");
  assert.equal(asked({ "ghcr.io": "https://ghcr.example.com" }, "mirror.gcr.io/library/redis:8"), undefined);
  const copy = mirrorEndpoint(mirrorFor(mirrors, parseRef("mirror.gcr.io/library/redis:8")));
  assert.deepEqual(copy.headers, { Authorization: `Basic ${btoa("me:secret")}` });
});

// a tar with one file
function tarOf(name, text) {
  const h = Buffer.alloc(512);
  for (const [value, at] of [[name, 0], ["0000644\0", 100], ["0000000\0", 108], ["0000000\0", 116], [text.length.toString(8).padStart(11, "0") + "\0", 124],
    ["00000000000\0", 136], [" ".repeat(8), 148], ["0", 156], ["ustar\x0000", 257]]) h.write(value, at, "latin1");
  h.write(h.reduce((a, b) => a + b, 0).toString(8).padStart(6, "0") + "\0 ", 148, "latin1");
  return Buffer.concat([h, Buffer.from(text), Buffer.alloc((512 - text.length % 512) % 512 + 1024)]);
}

test("a layer from a file that the caller has", async () => {
  const images = new Images({}), file = gzipSync(tarOf("etc/hello", "world")), digest = "sha256:" + createHash("sha256").update(file).digest("hex");
  let asked = 0;
  const read = async () => { asked++; return new Blob([file]); };
  for (let i = 0; i < 2; i++) {
    const { id, index } = await images.layer(digest, read);
    assert.equal(id, digest);
    assert.ok(index.size > 0);
  }
  assert.equal(asked, 1);
  const { data } = await images.store.files(digest);
  assert.equal(await (await layerFile(data, "etc/hello")).text(), "world");

  // The store is the one of all clusters of this browser: nothing gets in under a wrong name.
  const wrong = "sha256:" + "0".repeat(64);
  await assert.rejects(images.layer(wrong, read), { code: "digest-mismatch" });
  assert.equal(await images.store.index(wrong), null);
});

test("a pull tries once more when the storage was full and unused layers went", async () => {
  const images = new Images({}), file = gzipSync(tarOf("etc/hello", "world")), digest = "sha256:" + createHash("sha256").update(file).digest("hex");
  await images.open();
  const { store } = images, add = store.add.bind(store);
  let full = 0, unused = false;
  store.add = async (...args) => {
    if (full-- > 0) throw new DOMException("no room", "QuotaExceededError");
    return add(...args);
  };
  store.makeRoom = async () => unused;
  const pull = () => images.layer(digest, async () => new Blob([file]));
  full = 1;
  await assert.rejects(pull(), { code: "no-space", message: /no space left on device/ });
  unused = true; full = 2;
  await assert.rejects(pull(), { code: "no-space" });
  full = 1;
  assert.ok((await pull()).index.size > 0);
});

test("a pull tells how much of the missing layers came", async (t) => {
  const sha = (b) => "sha256:" + createHash("sha256").update(b).digest("hex");
  const files = ["one", "two", "late"].map((name) => gzipSync(tarOf(name, name.repeat(1000))));
  const config = Buffer.from(JSON.stringify({ os: "linux", architecture: "arm64", config: {} }));
  const blobs = new Map([config, ...files].map((b) => [sha(b), b]));
  const manifest = JSON.stringify({ config: { digest: sha(config), size: config.length }, layers: files.map((b) => ({ digest: sha(b), size: b.length })) });
  t.mock.method(globalThis, "fetch", async (url) => new Response(url.includes("/manifests/") ? manifest : blobs.get(url.split("/").pop())));
  const images = new Images({ registry: "https://hub.example.com" }), seen = [];
  const pull = () => images.pull("app", { later: () => 1, onProgress: (...p) => seen.push(p) });
  await Promise.all((await pull()).late);
  const total = files[0].length + files[1].length;
  assert.deepEqual(seen.at(-1), [total, total]);
  assert.ok(seen.every(([n, all], i) => all === total && n >= (seen[i - 1]?.[0] ?? 0)));
});

test("the login of a mirror stays with its server", () => {
  const login = { Authorization: `Basic ${btoa("me:secret")}` }, headers = { "X-Token": "abc" };
  const of = (parts, more) => mirrorEndpoint({ url: "https://me:secret@hub.example.com", parts, ...more });
  assert.equal(of("https://hub.example.com/index").partsHeaders, undefined); // the same as the mirror
  assert.deepEqual(of("https://index.example.com", { headers }).partsHeaders, headers);
  assert.deepEqual(of("https://index.example.com").headers, login);
  assert.deepEqual(of("https://me:secret@index.example.com", { partsHeaders: {} }).partsHeaders, login);
  assert.equal(of("https://me:secret@index.example.com").parts, "https://index.example.com");
});
