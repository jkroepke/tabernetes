#!/bin/sh
# Builds dist/vmlinux.wasm: Linux for wasm (arch/wasm of jkroepke/linux, branch
# tabernetes/7.4-wasm), built as wasm64 and lowered to a 32-bit memory.
#
#   build.sh [work directory]     default: ../.build/wasmkernel
#
# Needs clang, wasm-ld, ld.lld (for the arm64 vdso) and llvm-ar of LLVM 20 or newer (LLVM=-20: the suffix
# of the tools, as for the kernel), make, flex, bison, bc, and Node.js with
# npm for wasm-opt of Binaryen (or WASM_OPT: a wasm-opt of version 134 or
# newer). The CPU of user mode is built by cpu/build.sh.
set -eu

LINUX_REPO="${LINUX_REPO:-https://github.com/jkroepke/linux}"
# branch tabernetes/7.4-wasm
LINUX_COMMIT=${LINUX_COMMIT:-bd05c3c16ed15e2aa553e00b869db25cf740969b}
LLVM="${LLVM:--20}"
BINARYEN_VERSION=134.0.0
BINARYEN_INTEGRITY=sha512-iKmXcktGAG8SaA5fO89u/d+c4CI5cFttwa1jy092kLMaRsleMssPWa5cTDlc39iNVd5gzA+nv+ssqzR1eVUeJQ==

here=$(cd "$(dirname "$0")" && pwd)
work="${1:-$here/../.build/wasmkernel}"
mkdir -p "$work" "$here/dist"
work=$(cd "$work" && pwd)

if [ -z "${WASM_OPT:-}" ]; then
  # the release of Binaryen as its npm package (wasm-opt compiled to wasm)
  if [ ! -x "$work/binaryen/package/bin/wasm-opt" ]; then
    mkdir -p "$work/binaryen"
    (cd "$work/binaryen" && npm pack --silent "binaryen@$BINARYEN_VERSION" >/dev/null)
    tgz="$work/binaryen/binaryen-$BINARYEN_VERSION.tgz"
    sum="sha512-$(openssl dgst -sha512 -binary "$tgz" | openssl base64 -A)"
    [ "$sum" = "$BINARYEN_INTEGRITY" ] || {
      echo "binaryen: checksum mismatch: $sum" >&2
      exit 1
    }
    tar -xzf "$tgz" -C "$work/binaryen"
  fi
  WASM_OPT="$work/binaryen/package/bin/wasm-opt"
fi
export WASM_OPT

if [ ! -d "$work/linux/.git" ]; then
  git init -q "$work/linux"
fi
if [ "$(git -C "$work/linux" rev-parse -q --verify HEAD 2>/dev/null | cut -c1-${#LINUX_COMMIT})" != "$LINUX_COMMIT" ]; then
  git -C "$work/linux" fetch -q --depth 1 "$LINUX_REPO" "$LINUX_COMMIT"
  git -C "$work/linux" checkout -q --detach FETCH_HEAD
fi

kmake() {
  make -C "$work/linux" ARCH=wasm LLVM="$LLVM" LD="wasm-ld$LLVM" "$@"
}
KCONFIG_ALLCONFIG=arch/wasm/configs/pod.config kmake allnoconfig >/dev/null
kmake -j"$(nproc)" vmlinux.wasm
cp "$work/linux/vmlinux.wasm" "$here/dist/vmlinux.wasm"
# the kernel has a copy of the contract with the CPU
cmp "$work/linux/arch/wasm/include/asm/a64_cpu.h" "$here/cpu/include/a64_cpu.h" ||
  echo "warning: a64_cpu.h of the kernel differs from cpu/include/a64_cpu.h" >&2
# the network adapter of v86 for the host (host/v86.mjs), without the debug code
if [ -n "${V86_DIR:-}" ]; then
  node "$here/host/bundle.mjs" "$V86_DIR" "$here/dist/v86-host.mjs"
fi
ls -l "$here/dist"
