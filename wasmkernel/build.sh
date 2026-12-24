#!/bin/sh
# Builds dist/vmlinux.wasm (Linux for wasm32 with the patches of patches/) and
# dist/v86-user.wasm (the CPU of user mode).
#
#   build.sh [work directory]     default: ../.build/wasmkernel
#
# Needs clang, wasm-ld and llvm-ar of LLVM 20 or newer (LLVM=-20: the suffix
# of the tools, as for the kernel), make, flex, bison, bc; for v86 a checkout
# of jkroepke/v86 with the user-mode run in V86_DIR and its tool chain (Rust).
set -eu

LINUX_REPO="${LINUX_REPO:-https://github.com/gregkh/linux}"
# v7.4
LINUX_COMMIT="${LINUX_COMMIT:-bff023e2cc93e997327b43f4526eafbdf1b62eb8}"
LLVM="${LLVM:--20}"

here=$(cd "$(dirname "$0")" && pwd)
work="${1:-$here/../.build/wasmkernel}"
mkdir -p "$work" "$here/dist"
work=$(cd "$work" && pwd)

if [ ! -d "$work/linux/.git" ]; then
	git init -q "$work/linux"
	git -C "$work/linux" fetch -q --depth 1 "$LINUX_REPO" "$LINUX_COMMIT"
	git -C "$work/linux" checkout -q -b wasm FETCH_HEAD
	git -C "$work/linux" -c user.name=build -c user.email=build@localhost am -q "$here"/patches/*.patch
fi

kmake() {
	make -C "$work/linux" ARCH=wasm LLVM="$LLVM" LD="wasm-ld$LLVM" "$@"
}
KCONFIG_ALLCONFIG=arch/wasm/configs/pod.config kmake allnoconfig >/dev/null
kmake -j"$(nproc)" vmlinux.wasm
cp "$work/linux/vmlinux.wasm" "$here/dist/vmlinux.wasm"

if [ -n "${V86_DIR:-}" ]; then
	make -C "$V86_DIR" build/v86-user.wasm
	cp "$V86_DIR/build/v86-user.wasm" "$here/dist/v86-user.wasm"
fi
ls -l "$here/dist"
