#!/bin/sh
# SPDX-License-Identifier: MIT
# build-smp.sh <directory>: the CPU for a machine with several of them, cpu0.wasm to cpu7.wasm.
# Each has its statics and tables in 16 MiB of its own (src/smp.rs), so each is another build.
# ../smp.mjs puts them into the kernel.
set -eu
mkdir -p "$1"
out=$(cd "$1" && pwd)
cd "$(dirname "$0")"
builds=""
for n in 0 1 2 3 4 5 6 7; do
  A64_CPU=$n cargo build --release --locked --features smp --target-dir "target/smp$n" \
    --config "target.wasm32-unknown-unknown.rustflags=['-Ctarget-feature=+atomics', '-Clink-arg=--global-base=$((n * 16777216 + 65536))']" &
  builds="$builds $!"
done
for b in $builds; do wait "$b"; done
for n in 0 1 2 3 4 5 6 7; do cp "target/smp$n/wasm32-unknown-unknown/release/a64_cpu.wasm" "$out/cpu$n.wasm"; done
