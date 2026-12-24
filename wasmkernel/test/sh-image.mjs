#!/usr/bin/env node
// Runs a shell command in an image (test/pull.sh) on the wasm kernel: a busybox initramfs
// mounts the image over 9p and chroots.
//   sh-image.mjs <image dir> <command>
// BUSYBOX, V86_DIR, WASMKERNEL_DIST as in bench.mjs; MOUNT_OPTS, READ=sync|async|memory, STATS=1
import fs from "node:fs";
import path from "node:path";
import { boot } from "../host/kernel-i386.mjs";
import { cpio } from "../host/cpio.mjs";
import { p9 } from "../host/p9.mjs";
import { v86lib } from "../host/v86.mjs";
import { loadImage, rootTree } from "./image.mjs";

const env = process.env, here = import.meta.dirname;
const dist = env.WASMKERNEL_DIST ?? path.join(here, "../dist");
const [dir, command] = process.argv.slice(2);
const opts = env.MOUNT_OPTS ?? "trans=wasm,version=9p2000.L,cache=loose,ignoreqv,msize=262144";
const init = `#!/bin/sh
mount -t proc proc /proc
ifconfig lo 127.0.0.1 up
mkdir /mnt
mount -t 9p -o ${opts} rootfs /mnt || { echo mount failed; poweroff -f; }
mount -t proc proc /mnt/proc
mount -t devtmpfs dev /mnt/dev
mount -t tmpfs tmp /mnt/tmp
chroot /mnt /bin/sh -c "$(cat /cmd)"
echo "@exit $?"
poweroff -f
`;
const initrd = cpio([
  ...["bin", "dev", "proc", "sys", "tmp"].map((name) => ({ name, dir: true })),
  { name: "dev/console", dev: [5, 1] },
  { name: "dev/null", dev: [1, 3], mode: 0o666 },
  { name: "bin/busybox", mode: 0o755, data: fs.readFileSync(env.BUSYBOX) },
  ...["sh", "mount", "mkdir", "chroot", "cat", "echo", "poweroff", "ifconfig"].map((a) => ({ name: "bin/" + a, link: "busybox" })),
  { name: "cmd", data: command },
  { name: "init", mode: 0o755, data: init },
]);
// the bundle of build.sh, or the sources of a checkout (with their debug code)
const bundle = path.join(dist, "v86-host.mjs");
const v86 = !env.V86_SRC && fs.existsSync(bundle) ? await import(bundle) : await v86lib(env.V86_DIR);
const image = loadImage(dir, { read: env.READ });
const { tree, storage } = rootTree(image);
const fs9p = new v86.FS(storage);
fs9p.load_from_json(tree.v86());
const stats = {};
const t0 = performance.now();
const vm = await boot({
  v86: fs.readFileSync(path.join(dist, "v86-user.wasm")), vmlinux: fs.readFileSync(path.join(dist, "vmlinux.wasm")),
  initrd, memory: 256 << 20, cmdline: env.CMDLINE ?? "console=hvc0 quiet",
  write: (bytes) => fs.writeSync(1, bytes),
  devices: [p9({ Virtio9p: v86.Virtio9p, mounts: { rootfs: fs9p }, stats })],
});
await vm.done;
if (env.STATS) console.error(`${(performance.now() - t0).toFixed(0)} ms; 9p ${JSON.stringify(stats)}; layers ${JSON.stringify(image.stats)}`);
process.exit(0);
