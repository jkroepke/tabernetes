// Boots the kernel with a busybox initramfs and checks what a pod needs first: a shell,
// fork, exec, wait, pipes, /proc. Run with Node.js 24+:
//   BUSYBOX=<static linux/arm64 busybox> node --test wasmkernel/test/
// The kernel and the CPU (a64-cpu.wasm) come from wasmkernel/dist (mise run
// wasmkernel), or WASMKERNEL_DIST.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { boot } from "../host/kernel.mjs";
import { cpio } from "../host/cpio.mjs";

// a page without cross-origin isolation (GitHub Pages) has none, and a pod with one CPU must run there
delete globalThis.SharedArrayBuffer;

const dist = process.env.WASMKERNEL_DIST ?? path.join(import.meta.dirname, "../dist");
const busybox = process.env.BUSYBOX;

async function run(script, { memory = 128 << 20 } = {}) {
  const applets = ["sh", "ls", "cat", "echo", "true", "mount", "seq", "wc", "sha256sum", "sleep", "poweroff", "kill", "uname", "dmesg", "grep"];
  const initrd = cpio([
    ...["bin", "dev", "proc", "sys", "tmp"].map((name) => ({ name, dir: true })),
    { name: "dev/console", dev: [5, 1] },
    { name: "dev/null", dev: [1, 3], mode: 0o666 },
    { name: "bin/busybox", mode: 0o755, data: fs.readFileSync(busybox) },
    ...applets.map((a) => ({ name: "bin/" + a, link: "busybox" })),
    { name: "init", mode: 0o755, data: "#!/bin/sh\nmount -t proc proc /proc\n" + script + "\npoweroff -f\n" },
  ]);
  let out = "";
  const t0 = performance.now();
  const vm = await boot({
    cpu: fs.readFileSync(path.join(dist, "a64-cpu.wasm")), vmlinux: fs.readFileSync(path.join(dist, "vmlinux.wasm")),
    initrd, memory, cmdline: "console=hvc0 quiet",
    write: (bytes) => { out += Buffer.from(bytes).toString(); },
  });
  const how = await vm.done;
  return { out, how, stats: vm.stats, busy: vm.busy(), ms: performance.now() - t0 };
}

test("boots to a shell: fork, exec, wait, pipes, /proc", { skip: !busybox && "BUSYBOX is not set" }, async () => {
  const { out, how } = await run("echo hello; ls /; cat /proc/self/status; seq 1 1000 | wc -l; true; echo rc=$?; uname -m; cat /proc/self/maps; cat /proc/self/cgroup; grep -m1 ^Private_Dirty: /proc/self/smaps; cat /proc/self/coredump_filter");
  assert.equal(how, 0, out);
  assert.match(out, /^aarch64\r?$/m);
  assert.match(out, /\[sigpage\]/);
  // the entrypoint of mariadb reads the first, redis exits without the second, elasticsearch without the third
  assert.match(out, /^0::\/\r?$/m);
  assert.match(out, /^Private_Dirty: +\d+ kB\r?$/m);
  assert.match(out, /^00000023\r?$/m);
  assert.match(out, /^hello\r?$/m);
  assert.match(out, /Name:\tcat/);
  assert.match(out, /^1000\r?$/m);
  assert.match(out, /^rc=0\r?$/m);
});

test("user code, timers and signals", { skip: !busybox && "BUSYBOX is not set" }, async () => {
  const { out, how } = await run(`seq 1 200000 | sha256sum; sleep 0.2; sleep 10 & kill $!; wait $!; echo rc=$?
trap 'echo got USR1' USR1; kill -USR1 $$; echo after
(trap 'echo child TERM; exit 7' TERM; sleep 5 & wait) & sleep 0.3; kill $!; wait $!; echo rc=$?
dmesg | grep -c -E 'WARNING|BUG:'`);
  assert.equal(how, 0, out);
  assert.match(out, /5af7b95208fdcff454bab3f5eddf567a688a3796c703d4fef91072e38645c062/);
  assert.match(out, /^rc=143\r?$/m);
  assert.match(out, /^got USR1\r?\nafter\r?$/m);
  assert.match(out, /^child TERM\r?\nrc=7\r?\n0\r?$/m);
});

test("the time that the CPU worked", { skip: !busybox && "BUSYBOX is not set" }, async () => {
  const idle = await run("sleep 1.5"), work = await run("seq 1 1500000 | sha256sum");
  assert.ok(idle.busy > 0 && idle.ms - idle.busy > 1300, `${idle.busy} of ${idle.ms} ms`);
  assert.ok(work.busy / work.ms > 0.7 && work.busy <= work.ms + 1, `${work.busy} of ${work.ms} ms`);
});
