#!/bin/sh
# Builds the test programs into test/bin (aarch64-linux-gnu-gcc). BUSYBOX: a
# static linux/arm64 busybox for test/run.test.mjs (../../test/setup.sh has one).
set -eu
here=$(cd "$(dirname "$0")" && pwd)
mkdir -p "$here/bin"
CC="${CC:-aarch64-linux-gnu-gcc}"
FLAGS="-O2 -static -nostdlib -ffreestanding -fno-stack-protector -fno-asynchronous-unwind-tables -march=armv8.2-a -Wl,--build-id=none"
# prog has a section that is writable and executable on purpose: it changes its own code
# shellcheck disable=SC2086 # several flags
$CC $FLAGS -Wl,--no-warn-rwx-segments -o "$here/bin/prog" "$here/prog.c"
# shellcheck disable=SC2086 # several flags
$CC $FLAGS -mgeneral-regs-only -o "$here/bin/difftest" "$here/difftest.c"
# shellcheck disable=SC2086 # several flags
$CC $FLAGS -o "$here/bin/flush" "$here/flush.c"
# shellcheck disable=SC2086 # several flags
$CC $FLAGS -march=armv8.2-a+fp16 -mgeneral-regs-only -o "$here/bin/halves" "$here/halves.c"
if [ -n "${BUSYBOX:-}" ]; then cp "$BUSYBOX" "$here/bin/busybox"; fi
$CC -DMODE=9 -static -nostdlib -Wl,--build-id=none -Wl,-z,max-page-size=4096 -o "$here/bin/calls" "$here/micro.S"
ls -l "$here/bin"
