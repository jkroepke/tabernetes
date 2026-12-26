import assert from "node:assert/strict";
import test from "node:test";
import { mirrorEndpoint, mirrorFor, parseRef } from "../api/images.mjs";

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
