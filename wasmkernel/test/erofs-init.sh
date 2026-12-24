#!/bin/sh
# Builds the init of the erofs comparison (pod-bench.mjs, MOUNT=erofs): vm/init/init.c with
# another root. Not for a release: the root over 9p is what tabernetes uses.
#   erofs-init.sh <out> [zig target, default x86-linux-musl]
set -eu
here=$(cd "$(dirname "$0")" && pwd)
out=$1; shift
tmp=$(mktemp -d)
python3 - "$here/../../vm/init/init.c" "$tmp/init.c" <<'PY'
import sys
s = open(sys.argv[1]).read()
a = '  if (mount(ROOT_TAG, NEW_ROOT, "9p", 0, opts) < 0) return fail("mount 9p: %s", errtext(errno));'
b = '''  (void)opts;
  // the metadata on wblk0, the file data in the tar on wblk1, changes in a tmpfs
  mkdir("/lower", 0755);
  mkdir("/upper", 0755);
  if (mount("/dev/wblk0", "/lower", "erofs", MS_RDONLY, "device=/dev/wblk1") < 0) return fail("mount erofs: %s", errtext(errno));
  if (mount("tmpfs", "/upper", "tmpfs", 0, NULL) < 0) return fail("mount tmpfs: %s", errtext(errno));
  mkdir("/upper/u", 0755);
  mkdir("/upper/w", 0755);
  if (mount("overlay", NEW_ROOT, "overlay", 0, "lowerdir=/lower,upperdir=/upper/u,workdir=/upper/w") < 0) return fail("mount overlay: %s", errtext(errno));'''
assert a in s
open(sys.argv[2], "w").write(s.replace(a, b))
PY
python3 -m ziglang cc -target "${1:-x86-linux-musl}" -static -Os -s -o "$out" "$tmp/init.c"
rm -rf "$tmp"
