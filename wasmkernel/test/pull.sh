#!/bin/sh
# Fetches an image from Docker Hub without Docker, for the tests: the manifest, the config and
# the layers (unpacked to tar, as api/layers.mjs keeps them in OPFS).
#
#   pull.sh <repository>[:tag] <directory> [architecture, default arm64]
#
# REGISTRY: a pull-through mirror that needs no token (default: Docker Hub)
#
# The files are data from the network: they are only read by the tests and run in the VM.
set -eu
ref=$1 out=$2 arch=${3:-arm64}
repo=${ref%%:*} tag=${ref#*:}
[ "$tag" = "$ref" ] && tag=latest
case $repo in */*) ;; *) repo=library/$repo ;; esac
mkdir -p "$out"
registry=${REGISTRY:-https://registry-1.docker.io}
token=
[ -n "${REGISTRY:-}" ] || token=$(curl -fsS "https://auth.docker.io/token?service=registry.docker.io&scope=repository:$repo:pull" | jq -r .token)
get() {
  curl -fsSL ${token:+-H "Authorization: Bearer $token"} \
    -H "Accept: application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json" \
    "$registry/v2/$repo/$1"
}
get "manifests/$tag" >"$out/index.json"
digest=$(jq -r --arg a "$arch" '.manifests[]? | select(.platform.architecture == $a and .platform.os == "linux") | .digest' "$out/index.json" | head -1)
if [ -n "$digest" ]; then get "manifests/$digest" >"$out/manifest.json"; else cp "$out/index.json" "$out/manifest.json"; fi
get "blobs/$(jq -r .config.digest "$out/manifest.json")" >"$out/config.json"
for layer in $(jq -r '.layers[].digest' "$out/manifest.json"); do
  f="$out/${layer#sha256:}.tar"
  [ -s "$f" ] && continue
  get "blobs/$layer" | gzip -dc >"$f.tmp"
  mv "$f.tmp" "$f"
done
ls -l "$out"
