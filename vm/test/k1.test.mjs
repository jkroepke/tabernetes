// The kernel alone: it boots without a CPU of user mode until it starts /init.
//   node --test vm/test/k1.test.mjs      (Node.js 24.20+; VM_DIST or ../dist)
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { boot } from "../host/kernel.ts";
import { cpio } from "../host/cpio.ts";

const dist = process.env.VM_DIST ?? path.join(import.meta.dirname, "../dist");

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

// Firefox reports what nobody catches when a worker ends, and a task that exits rejects with DEAD: its promise
// must have a handler before another task runs
test("the promise of a task has its catch at once", async () => {
  const { promising } = WebAssembly;
  let tasks = 0, late = 0;
  WebAssembly.promising = (f) => {
    const run = promising(f);
    return (...args) => {
      const p = run(...args), then = p.then;
      let caught = false;
      p.then = (...handlers) => { caught = true; return then.apply(p, handlers); };
      tasks++;
      queueMicrotask(() => { if (!caught) late++; });
      return p;
    };
  };
  try {
    const vm = await boot({ vmlinux: fs.readFileSync(path.join(dist, "vmlinux.wasm")), memory: 128 << 20, cmdline: "console=hvc0", write: () => {} });
    await vm.done;
  } finally {
    WebAssembly.promising = promising;
  }
  assert.ok(tasks > 10, `${tasks} tasks`);
  assert.equal(late, 0, `of ${tasks} tasks`);
});
