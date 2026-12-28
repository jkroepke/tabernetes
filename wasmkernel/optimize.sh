#!/bin/sh
# optimize.sh <directory>: makes the Wasm files of the pods in it smaller, for a release
# (Dockerfile, OPTIMIZE). Needs wasm-opt of Binaryen.
set -eu
cd "$1"
features="--enable-bulk-memory --enable-mutable-globals --enable-nontrapping-float-to-int --enable-sign-ext --enable-simd --enable-reference-types --enable-multivalue"
# opt <file> <options>
opt() {
  file="$1"
  shift
  # shellcheck disable=SC2086 # a list
  wasm-opt $features "$@" "$file" -o "$file.opt"
  echo "optimize: $file $(wc -c <"$file") -> $(wc -c <"$file.opt") bytes"
  mv "$file.opt" "$file"
}
opt vmlinux.wasm -O2 &
kernel=$!
opt node/vmlinux.wasm --enable-threads -O2 &
node=$!
opt a64-cpu.wasm -O3
wait "$kernel"
wait "$node"
