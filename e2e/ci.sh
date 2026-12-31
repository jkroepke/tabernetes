#!/usr/bin/env bash
# Runs one of the browser checks against dist/, with its page and what else it needs. For
# .github/workflows/release-checks.yaml, and the same command works on a computer:
#
#   ci.sh pods|node|nodes|guest|remotenode|embed|lab|reset|resume|open|kubeapi|backend|nodegateway|parts|extension|update|conformance [regular expression]
#
# NODE_PATH        a node_modules with playwright (and puppeteer-core for FIREFOX)
# FIREFOX          the program: the check runs in it and not in Chromium
# CACHE            of page.mjs. join --here takes the node image of nodeimage.mjs from it
# OLD_DIST         update: the unpacked bundle of the last release
# GITHUB_API_TOKEN of page.mjs, optional: pods clones from GitHub. Only page.mjs gets it
# CONFORMANCE_DIR  conformance: the programs and results of conformance.cjs
#
# The pods reach the outside at port 80 of this machine. Without root on Linux:
# sudo sysctl -w net.ipv4.ip_unprivileged_port_start=80
# and for the pings of the check backend:
# sudo sysctl -w net.ipv4.ping_group_range='0 2147483647'
set -euo pipefail
cd "$(dirname "$0")"
check="$1" want="${2:-}"
github_token="${GITHUB_API_TOKEN:-}"
unset GITHUB_API_TOKEN
pids=()
trap 'kill "${pids[@]}" 2>/dev/null || true' EXIT

page=(env OUTSIDE_PORT=80 "REGISTRIES=registry.k8s.io,quay.io")
if [ "$check" = parts ] || [ "$check" = backend ]; then
  tmp="$(mktemp -d)"
  export BACKEND_BIN="$tmp/backend"
  (cd ../backend && go build -o "$BACKEND_BIN" .)
fi
if [ "$check" = parts ]; then
  "$BACKEND_BIN" -index-dir "$tmp/index" -registry-mirror docker.io=http://127.0.0.1:8079 &
  pids+=("$!")
  # a link of 50 Mbit/s
  page=(env INDEXER=http://127.0.0.1:8090/index/docker.io RATE=6 DELAY=30)
fi
if [ "$check" = backend ]; then
  # backend.cjs starts it, with rules for this machine
  page+=("BACKEND=http://127.0.0.1:8090#the-token-of-the-test")
fi
if [ "$check" = nodegateway ]; then
  AGENT_BIN="$(mktemp -d)/agent"
  export AGENT_BIN
  (cd ../node/agent && go build -o "$AGENT_BIN" .)
fi
(
  if [ -n "$github_token" ]; then export GITHUB_API_TOKEN="$github_token"; fi
  exec "${page[@]}" node page.mjs
) &
pids+=("$!")
curl -sSf --retry 20 --retry-connrefused --retry-delay 1 -o /dev/null http://127.0.0.1:8079/

case "$check" in
pods) node check.cjs ;;
node | nodes | embed | lab | reset | resume | open | kubeapi | backend | nodegateway | extension) node "$check.cjs" ;;
guest | remotenode) GUEST="${FIREFOX:+firefox}" node "$check.cjs" ;;
parts)
  # the service makes an index at the first pull, and a pod starts sooner only with one
  node parts.cjs "a pod starts before its image is there" >/dev/null || true
  node parts.cjs
  ;;
update) node update.cjs "$OLD_DIST" ;;
conformance)
  # what failed runs once more: a few tests depend on where their pods land
  node conformance.cjs "$CONFORMANCE_DIR" "$want" || node conformance.cjs "$CONFORMANCE_DIR" "$want"
  ;;
*)
  echo "ci.sh: no check $check" >&2
  exit 2
  ;;
esac
