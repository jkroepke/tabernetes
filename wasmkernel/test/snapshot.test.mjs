// A snapshot of the booted kernel: PID 1 asks for it, the host keeps the memory, and new
// kernels start from it without a boot. The kernel threads have no stack in the snapshot
// and start their function again (arch/wasm/kernel/snapshot.c).
//   BUSYBOX=<static linux/arm64 busybox> SNAP=<zig cc -target aarch64-linux-musl -static user/snap.c>
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { boot } from "../host/kernel.mjs";
import { cpio } from "../host/cpio.mjs";

const dist = process.env.WASMKERNEL_DIST ?? path.join(import.meta.dirname, "../dist");
const { BUSYBOX, SNAP } = process.env;

const AFTER = `echo resumed; date +%Y; cat /proc/sys/kernel/random/uuid
echo data > /tmp/f; cat /tmp/f; seq 1 500 | wc -l; sleep 0.3; echo slept
ps | grep -c '\\[k'
dmesg | grep -E 'WARNING|BUG:|Call Trace'; echo warnings=$?
poweroff -f
`;

test("kernels start from a snapshot", { skip: !(BUSYBOX && SNAP) && "BUSYBOX or SNAP is not set" }, async () => {
  const applets = ["sh", "ls", "cat", "echo", "seq", "wc", "sleep", "poweroff", "dmesg", "grep", "date", "head", "sha256sum", "ps", "mount"];
  const initrd = cpio([
    ...["bin", "dev", "proc", "sys", "tmp"].map((name) => ({ name, dir: true })),
    { name: "dev/console", dev: [5, 1] },
    { name: "dev/null", dev: [1, 3], mode: 0o666 },
    { name: "bin/busybox", mode: 0o755, data: fs.readFileSync(BUSYBOX) },
    ...applets.map((a) => ({ name: "bin/" + a, link: "busybox" })),
    { name: "init", mode: 0o755, data: fs.readFileSync(SNAP) },
    { name: "after", data: AFTER },
  ]);
  const [cpu, vmlinux] = await Promise.all(["a64-cpu.wasm", "vmlinux.wasm"].map((f) => WebAssembly.compile(fs.readFileSync(path.join(dist, f)))));
  const memory = 256 << 20;
  const run = async (o) => {
    let out = "", first = 0;  // first: when the line of init or of /after came
    const t0 = performance.now();
    const vm = await boot({ cpu, vmlinux, memory, cmdline: "console=hvc0 quiet", ...o, write: (b) => { out += Buffer.from(b).toString(); if (!first && /^(before the snapshot|resumed)/m.test(out)) first = performance.now() - t0; } });
    return { how: await vm.done, out, first };
  };

  let snapshot;
  const a = await run({ initrd, onSnapshot: (s) => { snapshot = s; } });
  assert.equal(a.how, "snapshot", a.out);
  assert.match(a.out, /before the snapshot/);
  assert.ok(snapshot.pages.length > 100);

  // a second boot, for the time with warm code
  const a2 = await run({ initrd, onSnapshot: () => {} });

  const outs = [];
  for (let i = 0; i < 3; i++) {
    const b = await run({ snapshot });
    assert.equal(b.how, 0, b.out);
    assert.doesNotMatch(b.out, /before the snapshot/);
    assert.match(b.out, new RegExp(`^resumed\\r?\\n${new Date().getFullYear()}\\r?$`, "m"), b.out);
    assert.match(b.out, /^data\r?\n500\r?\nslept\r?$/m, b.out);
    assert.match(b.out, /^warnings=1\r?$/m, b.out);
    outs.push(b);
  }
  // every start has its own random numbers
  const sums = outs.map((b) => /^([0-9a-f-]{36})\r?$/m.exec(b.out)[1]);
  assert.equal(new Set(sums).size, sums.length);
  console.log(`snapshot: ${snapshot.pages.length} pages (${(snapshot.data.length / 2 ** 20).toFixed(1)} MiB); a boot to the first line of init ${a.first.toFixed(1)} ms, a second one ${a2.first.toFixed(1)} ms; a start from the snapshot to the first line of the shell that init runs then ${outs.map((b) => b.first.toFixed(1)).join(", ")} ms (compiled modules)`);
});
