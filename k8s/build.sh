#!/bin/bash
# build.sh <kubernetes checkout> <out.wasm>
# Builds the tabernetes binary from a checkout prepared by patch.go: <out.wasm>,
# and in the directory <out>.cold the code that the page loads when it needs it.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
K="$1"
OUT="$(cd "$(dirname "$2")" && pwd)/$(basename "$2")"
cd "$K"
V=$(git describe --tags --exact-match 2>/dev/null || echo v0.0.0)
MAJOR=$(echo "$V" | sed -E 's/^v([0-9]+)\..*/\1/')
MINOR=$(echo "$V" | sed -E 's/^v[0-9]+\.([0-9]+)\..*/\1/')
COMMIT=$(git rev-parse HEAD)
DATE=$(git show -s --format=%cI HEAD | sed -E 's/\+00:00$/Z/')
LD="-w" # no -s: split.mjs needs the names of the functions, and drops them
for pkg in k8s.io/component-base/version k8s.io/client-go/pkg/version; do
  LD="$LD -X $pkg.gitVersion=$V -X $pkg.gitMajor=$MAJOR -X $pkg.gitMinor=$MINOR -X $pkg.gitCommit=$COMMIT -X $pkg.gitTreeState=clean -X $pkg.buildDate=$DATE"
done
# Without a change of Go code, go build would keep the old output, which is the
# split one.
rm -f "$OUT"
# The overlay is from patch.go (dropMethodsByName). -dumpdep lists on stderr
# what the linker keeps, and marks the functions that call methods by name.
if ! GOOS=js GOARCH=wasm go build -trimpath -overlay=.tabernetes/overlay.json -ldflags="$LD -dumpdep" -o "$OUT" ./cmd/tabernetes 2>"$OUT.deps"; then
  grep -v " -> " "$OUT.deps" >&2 || true
  exit 1
fi
if grep -m 1 "<ReflectMethod> -> " "$OUT.deps" >&2; then
  echo "build.sh: this function calls methods by name, so the linker keeps every method (dropMethodsByName in patch.go)" >&2
  exit 1
fi
rm "$OUT.deps"
# Save the heap after package init into the binary (snapshot.mjs): the page
# skips ~0.9 s of init in every tab and in the shared worker.
EXEC="$(go env GOROOT)/lib/wasm/wasm_exec.js"
node "$HERE/snapshot.mjs" "$OUT" "$EXEC" "$HERE/../web/src/fs.js"
# Take the functions out that a first visit does not run. hot.txt has the ones
# that it runs. "mise run train" finds them again, which takes about a minute. A
# visit up to the first pod (a few seconds) adds what is newer than hot.txt.
train() { node --allow-natives-syntax --no-flush-liftoff-code "$HERE/train.mjs" "$OUT" "$EXEC" "$HERE/../web/src" "$HERE/hot.txt" "$@"; }
if [ -n "${TRAIN:-}" ]; then train; fi
train "$OUT.hot"
node "$HERE/split.mjs" "$OUT" "$OUT.hot" "${OUT%.wasm}.cold"
rm "$OUT.hot"
# The license texts of what the binary is built from, next to it
# (<out>.licenses): Go, Kubernetes and every module it links from vendor/.
# The web task puts them into dist/THIRD-PARTY-LICENSES.txt.
{
  section() { printf '%s\n%s\n%s\n\n' "================================================================================" "$1" "================================================================================"; }
  section "Go $(go env GOVERSION) (runtime, standard library, wasm_exec.js)"
  cat "$(go env GOROOT)/LICENSE"
  echo
  section "Kubernetes $V (k8s.io/kubernetes and its staging modules k8s.io/*)"
  cat LICENSE
  echo
  GOOS=js GOARCH=wasm go list -deps -f '{{with .Module}}{{if .Version}}{{.Path}} {{.Version}}{{end}}{{end}}' ./cmd/tabernetes |
    LC_ALL=C sort -u | while read -r mod ver; do
    found=
    for f in "vendor/$mod"/LICENSE* "vendor/$mod"/LICENCE* "vendor/$mod"/COPYING* "vendor/$mod"/NOTICE*; do
      [ -f "$f" ] || continue
      [ -n "$found" ] || section "Go module $mod $ver"
      found=1
      cat "$f"
      echo
    done
    [ -n "$found" ] || {
      echo "build.sh: no license file in vendor/$mod" >&2
      exit 1
    }
  done
} >"$OUT.licenses"
