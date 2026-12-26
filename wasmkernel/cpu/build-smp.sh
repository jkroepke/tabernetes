#!/bin/sh
# SPDX-License-Identifier: MIT
# The CPU for a shared memory: ../dist/a64-cpu-smp<n>.wasm, one build per CPU, because the
# statics and tables of each have their own 16 MiB (src/smp.rs).
set -eu
here=$(cd "$(dirname "$0")" && pwd)
cd "$here"
mkdir -p ../dist
one() {
  base=$(($1 * 16777216 + 65536))
  A64_CPU=$1 CARGO_ENCODED_RUSTFLAGS="" RUSTFLAGS="-C target-feature=+atomics,+simd128,+bulk-memory,+nontrapping-fptoint,+sign-ext,+mutable-globals \
    -C link-arg=--import-memory -C link-arg=--no-stack-first -C link-arg=--global-base=$base -C link-arg=-zstack-size=262144 \
    -C link-arg=--export=__heap_base -C link-arg=--export-table -C link-arg=--growable-table" \
    sh -c 'unset CARGO_ENCODED_RUSTFLAGS; cargo build --release --features smp --target-dir "target/smp$A64_CPU"'
  node ../smp.mjs cpu "target/smp$1/wasm32-unknown-unknown/release/a64_cpu.wasm" "../dist/a64-cpu-smp$1.wasm"
}
for n in ${CPUS:-0 1 2 3}; do one "$n" & done
wait
