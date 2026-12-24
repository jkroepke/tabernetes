// Boots the kernel with a busybox initramfs and checks what a pod needs first: a shell,
// fork, exec, wait, pipes, /proc. Run with Node.js 24+:
//   BUSYBOX=<static linux/386 busybox> node --test wasmkernel/test/
// The kernel and v86 come from wasmkernel/dist (build.sh), or WASMKERNEL_DIST.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { boot } from "../host/kernel.mjs";
import { cpio } from "../host/cpio.mjs";

const dist = process.env.WASMKERNEL_DIST ?? path.join(import.meta.dirname, "../dist");
const busybox = process.env.BUSYBOX;

async function run(script, { memory = 128 << 20 } = {}) {
  const applets = ["sh", "ls", "cat", "echo", "true", "mount", "seq", "wc", "sha256sum", "sleep", "poweroff", "kill"];
  const initrd = cpio([
    ...["bin", "dev", "proc", "sys", "tmp"].map((name) => ({ name, dir: true })),
    { name: "dev/console", dev: [5, 1] },
    { name: "bin/busybox", mode: 0o755, data: fs.readFileSync(busybox) },
    ...applets.map((a) => ({ name: "bin/" + a, link: "busybox" })),
    { name: "init", mode: 0o755, data: "#!/bin/sh\nmount -t proc proc /proc\n" + script + "\npoweroff -f\n" },
  ]);
  let out = "";
  const vm = await boot({
    v86: fs.readFileSync(path.join(dist, "v86-user.wasm")), vmlinux: fs.readFileSync(path.join(dist, "vmlinux.wasm")),
    initrd, memory, cmdline: "console=hvc0 quiet",
    write: (bytes) => { out += Buffer.from(bytes).toString(); },
  });
  const how = await vm.done;
  return { out, how, stats: vm.stats };
}

test("boots to a shell: fork, exec, wait, pipes, /proc", { skip: !busybox && "BUSYBOX is not set" }, async () => {
  const { out, how } = await run("echo hello; ls /; cat /proc/self/status; seq 1 1000 | wc -l; true; echo rc=$?");
  assert.equal(how, 0, out);
  assert.match(out, /^hello\r?$/m);
  assert.match(out, /Name:\tcat/);
  assert.match(out, /^1000\r?$/m);
  assert.match(out, /^rc=0\r?$/m);
});

test("JIT code, timers and signals", { skip: !busybox && "BUSYBOX is not set" }, async () => {
  const { out, how, stats } = await run("seq 1 200000 | sha256sum; sleep 0.2; sleep 10 & kill $!; wait $!; echo rc=$?");
  assert.equal(how, 0, out);
  assert.match(out, /5af7b95208fdcff454bab3f5eddf567a688a3796c703d4fef91072e38645c062/);
  assert.match(out, /^rc=143\r?$/m);
  assert.ok(stats.modules > 0, "the JIT compiled nothing");
});
