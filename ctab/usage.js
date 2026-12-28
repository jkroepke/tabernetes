// What a machine of a tab uses, for cluster.usage() of the npm package.
const EXEC_PORT = 60250; // of init (vm/init/init.c)
const OUT_STDOUT = 1, OUT_EXIT = 3;

// machine tells what all of a machine (its handle, vm.js) uses, or null when its init does
// not answer. The CPU time is the one of its worker (busy in vm/host/kernel.mjs), which
// answers before the init does.
export async function machine(handle, name) {
  let cpu;
  void handle.cpuTime().then((s) => { cpu = s; });
  const m = await ask(handle, name);
  return m && { ...m, cpu: cpu ?? m.cpu };
}

function ask(handle, name) {
  return new Promise((resolve) => {
    let got = new Uint8Array(0), text = "";
    const done = (v) => { clearTimeout(timer); resolve(v); conn.close(); };
    const timer = setTimeout(() => done(null), 2000);
    const data = (b) => {
      const all = new Uint8Array(got.length + b.length);
      all.set(got); all.set(b, got.length);
      got = all;
      while (got.length >= 5) {
        const size = new DataView(got.buffer, got.byteOffset).getUint32(1);
        if (got.length < 5 + size) return;
        if (got[0] === OUT_EXIT) { done(parse(name, text)); return; }
        if (got[0] !== OUT_STDOUT) { done(null); return; } // an init that does not know it
        text += new TextDecoder().decode(got.subarray(5, 5 + size));
        got = got.subarray(5 + size);
      }
    };
    const conn = handle.connect(EXEC_PORT, () => conn.write(new TextEncoder().encode('{"usage":true}\n')), data, () => {}, () => done(null));
  });
}

// parse reads the answer of init: "cpu <ms>", "mem <KiB>" and "net <bytes in> ... <bytes out> ...".
export function parse(name, text) {
  const f = Object.fromEntries(text.trim().split("\n").map((l) => l.split(" ")).map(([k, ...v]) => [k, v.map(Number)]));
  if (!f.cpu || !f.mem) return null;
  return { name, cpu: f.cpu[0] / 1000, memory: f.mem[0] * 1024, received: f.net?.[0] ?? 0, sent: f.net?.[4] ?? 0 };
}
