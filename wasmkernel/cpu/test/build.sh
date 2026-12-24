#!/bin/sh
# Builds the test programs into test/bin (aarch64-linux-gnu-gcc) and fetches
# the static busybox of Alpine for aarch64.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
mkdir -p "$here/bin"
CC="${CC:-aarch64-linux-gnu-gcc}"
FLAGS="-O2 -static -nostdlib -ffreestanding -fno-stack-protector -fno-asynchronous-unwind-tables -march=armv8.2-a -Wl,--build-id=none"
# shellcheck disable=SC2086 # several flags
$CC $FLAGS -o "$here/bin/prog" "$here/prog.c"
# shellcheck disable=SC2086 # several flags
$CC $FLAGS -mgeneral-regs-only -o "$here/bin/difftest" "$here/difftest.c"
if [ ! -f "$here/bin/busybox" ]; then
  apk="busybox-static-1.37.0-r24.apk"
  tmp=$(mktemp -d)
  curl -fsS -o "$tmp/$apk" "https://dl-cdn.alpinelinux.org/alpine/v3.22/main/aarch64/$apk"
  tar -xzf "$tmp/$apk" -C "$tmp" bin/busybox.static 2>/dev/null
  cp "$tmp/bin/busybox.static" "$here/bin/busybox"
  rm -rf "$tmp"
fi
aarch64-linux-gnu-gcc -DMODE=9 -static -nostdlib -Wl,--build-id=none -Wl,-z,max-page-size=4096 -o "$here/bin/calls" "$here/micro.S"
ls -l "$here/bin"
