#!/bin/sh
# Makes what the tests of wasmkernel/ need: the test programs (linux/arm64) and the images.
# `mise run test-wasmkernel` calls it, and sources the environment that it writes.
#
#   setup.sh <directory>        writes <directory>/env.sh
#
# Needs aarch64-linux-gnu-gcc with the static libc (on arm64 the gcc of the distribution),
# Go, curl and jq. The images come from a mirror of Docker Hub without a rate limit (REGISTRY);
# they are only read by the tests and run in the VM.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
mkdir -p "$1/images" "$1/bin"
out=$(cd "$1" && pwd)
export REGISTRY="${REGISTRY:-https://mirror.gcr.io}"

for ref in busybox:1.37-musl alpine:3.22 debian:trixie-slim nginx:1.29; do
  dir="$out/images/${ref%%:*}"
  [ -f "$dir/.done" ] && continue
  "$here/pull.sh" "$ref" "$dir" >/dev/null
  touch "$dir/.done"
done
# the only layer of an image is its root file system
layer() { echo "$out/images/$1/$(jq -r '.layers[0].digest | sub("sha256:"; "")' "$out/images/$1/manifest.json").tar"; }

# every applet is a hard link of the same file, and only the first has the data
tar -xOf "$(layer busybox)" "$(tar -tvf "$(layer busybox)" | awk '$1 ~ /^-/ && $6 ~ /^bin\// { print $6; exit }')" >"$out/bin/busybox"
chmod +x "$out/bin/busybox"

cc() { aarch64-linux-gnu-gcc -O2 -Wno-unused-result "$@"; }
cc -pthread -o "$out/bin/ktest" "$here/user/ktest.c"
cc -pthread -static -o "$out/bin/ktest-static" "$here/user/ktest.c"
cc -pthread -static -o "$out/bin/smptest" "$here/user/smptest.c"
cc -static -o "$out/bin/snap" "$here/user/snap.c"
cc -static -o "$out/bin/fstest" "$here/user/fstest.c"
cc -static -o "$out/bin/fsx" "$here/user/fsx.c"
cc -static -o "$out/bin/udptest" "$here/user/udptest.c"
cc -static -o "$out/bin/nettest" "$here/user/nettest.c"
cc -static -o "$out/bin/iobench" "$here/user/iobench.c"
(cd "$here/user/gotest" && CGO_ENABLED=0 GOOS=linux GOARCH=arm64 go build -o "$out/bin/gotest" .)
BUSYBOX="$out/bin/busybox" "$here/../cpu/test/build.sh" >/dev/null
# the program of the workload "java" (workloads.mjs): only where there is a JDK
if command -v javac >/dev/null; then javac --release 21 -d "$out/bin" "$here/user/Hello.java"; fi

cat >"$out/env.sh" <<EOF
export BUSYBOX='$out/bin/busybox' ALPINE_ROOT='$(layer alpine)' DEBIAN_ROOT='$(layer debian)' IMAGES='$out/images'
export KTEST='$out/bin/ktest' KTEST_STATIC='$out/bin/ktest-static' SMPTEST='$out/bin/smptest' SNAP='$out/bin/snap' FSTEST='$out/bin/fstest' FSX='$out/bin/fsx' UDPTEST='$out/bin/udptest' NETTEST='$out/bin/nettest' GOTEST='$out/bin/gotest' BIN='$out/bin'
EOF
