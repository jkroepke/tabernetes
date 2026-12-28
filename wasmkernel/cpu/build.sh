#!/bin/sh
# Builds ../dist/a64-cpu.wasm: the AArch64 user-mode CPU (Rust, wasm32, no_std).
# Needs cargo with the target wasm32-unknown-unknown.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
cd "$here"
cargo build --release "$@"
mkdir -p ../dist
cp target/wasm32-unknown-unknown/release/a64_cpu.wasm ../dist/a64-cpu.wasm
# everything the module owns must be below the statics limit of layout.rs
node - ../dist/a64-cpu.wasm <<'JS'
const fs = require("fs");
const m = new WebAssembly.Module(fs.readFileSync(process.argv[2]));
const mem = new WebAssembly.Memory({ initial: 256 });
const table = [];
const i = new WebAssembly.Instance(m, { env: { memory: mem }, cpu: { now: () => 0, jit: () => 0, ahead() {}, ready: () => 0, turn() {}, known() {} } });
const heap = i.exports.__heap_base.value;
if (heap > 0x100000) { console.error(`statics end at ${heap}, over 1 MiB`); process.exit(1); }
console.log(`a64-cpu.wasm: ${fs.statSync(process.argv[2]).size} bytes, statics and stack end at ${heap}`);
JS
