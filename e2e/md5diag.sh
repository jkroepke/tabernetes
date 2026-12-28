#!/usr/bin/env bash
cd "$(dirname "$0")"
node page.mjs >/dev/null 2>&1 & P=$!
sleep 3
run() { echo "== $*"; timeout 200 env "$@" node md5diag.cjs 2>&1 | cut -c1-300; }
for round in 1 2 3; do
  run A=default
  run FIREFOX_PREFS='{"javascript.options.wasm_optimizingjit":false}'
  run FIREFOX_PREFS='{"javascript.options.wasm_baselinejit":false}'
  run FIREFOX=
done
kill $P
