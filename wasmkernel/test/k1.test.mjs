// The kernel alone: it boots without a CPU of user mode until it starts /init.
//   node --test wasmkernel/test/k1.test.mjs      (Node.js 24+; WASMKERNEL_DIST or ../dist)
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { boot } from "../host/kernel.mjs";
import { cpio } from "../host/cpio.mjs";

const dist = process.env.WASMKERNEL_DIST ?? path.join(import.meta.dirname, "../dist");

test("boots to Run /init", async () => {
  let out = "";
  const initrd = cpio([{ name: "dev", dir: true }, { name: "dev/console", dev: [5, 1] }, { name: "init", mode: 0o755, data: "#!/nothing\n" }]);
  const vm = await boot({
    vmlinux: fs.readFileSync(path.join(dist, "vmlinux.wasm")), initrd, memory: 128 << 20, cmdline: "console=hvc0",
    write: (bytes) => { out += Buffer.from(bytes).toString(); },
  });
  // /init is a script without an interpreter: the kernel goes on to the next one and panics
  assert.equal(await vm.done, 3, out);
  assert.match(out, /Run \/init as init process/);
  assert.doesNotMatch(out, /WARNING|BUG:/);
});
