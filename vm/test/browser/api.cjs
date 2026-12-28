#!/usr/bin/env node
// Checks the runtime API (vm/api) as a page uses it, in headless Chromium: images,
// containers, processes, volumes and the network. Prints a line per check and exits with 1 if
// one failed.
//
//   node ../../../e2e/page.mjs &                  serves the registry (Docker Hub with CORS)
//   NODE_PATH=<playwright> node api.cjs [bench]   bench: measures streams and calls instead
//
// URL     of page.mjs (default http://127.0.0.1:8079)
// VM_DIST  the kernel, the CPU and init (default: vm/dist)
// FIREFOX=<path of firefox>  takes a stock Firefox (needs puppeteer-core)
const http = require("node:http");
const fs = require("node:fs");
const { stripTypeScriptTypes } = require("node:module");
const path = require("node:path");
const { launch, cpu } = require("../../../e2e/tab.cjs");

const root = path.resolve(__dirname, "../../..");
const dist = path.resolve(process.env.VM_DIST ?? path.join(root, "vm/dist"));
const registry = process.env.URL ?? "http://127.0.0.1:8079";
const types = { ".mjs": "text/javascript", ".ts": "text/javascript", ".html": "text/html", ".wasm": "application/wasm" };

const server = http.createServer((q, s) => {
  const p = decodeURIComponent(new URL(q.url, "http://x").pathname);
  const file = p.startsWith("/dist/") ? path.join(dist, p.slice(6)) : path.join(root, p);
  if (!file.startsWith(dist) && !file.startsWith(path.join(root, "vm"))) { s.writeHead(403); return s.end(); }
  fs.readFile(file, (e, b) => {
    s.writeHead(e ? 404 : 200, { "content-type": types[path.extname(file)] ?? "application/octet-stream" });
    s.end(!e && file.endsWith(".ts") ? stripTypeScriptTypes(String(b)) : b);
  });
});

// Everything below runs in the page. t has what the checks share.
/* global webtux, worker, t */
const setup = async (url) => {
  const modules = await webtux.load({ kernel: "/dist/vmlinux.wasm", cpu: "/dist/a64-cpu.wasm", init: "/dist/init" });
  const images = await webtux.openImageStore({ worker, registry: url });
  globalThis.t = {
    modules, images, registry: url, busybox: await images.pull("busybox:1.37-musl"),
    boot: (o) => webtux.boot({ modules, worker, ...o }),
    ok(value, what) { if (!value) throw new Error(what); },
    sh: (machine, script, o) => machine.run({ image: t.busybox, args: ["sh", "-c", script], ...o }),
    direct: ({ out, input }) => new Promise((resolve, reject) => {
      const w = new Worker("/vm/test/browser/api-direct.mjs", { type: "module" });
      w.onmessage = ({ data }) => { w.terminate(); resolve({ ms: data.ms, bytes: out ? data.got : input }); };
      w.onerror = (e) => reject(new Error(e.message));
      w.postMessage({ modules, image: t.busybox, out, input });
    }),
    code: (promise) => promise.then(() => "no error", (e) => e.code ?? String(e)),
  };
};

const checks = {
  async "run a command, stdout and stderr apart"() {
    const m = await t.boot(), c = await t.sh(m, "echo out; echo err >&2; exit 3");
    const { process: p } = c, [out, err, { code }] = await Promise.all([p.stdout.text(), p.stderr.text(), p.exited]);
    t.ok(out === "out\n" && err === "err\n" && code === 3, JSON.stringify([out, err, code]));
    const again = await c.start();
    t.ok(await again.stdout.text() === "out\n", "the second start");
    await m.close();
    await m.closed;
    t.ok(await t.code(m.stats()) === "machine-closed", "a call after close");
  },
  async "an image that is present"() {
    t.ok((await t.images.get("busybox:1.37-musl")).present, "present");
    t.ok(await t.images.get("nothing-like-this") === null, "null");
    t.ok(await t.code(t.images.pull("jkroepke/nothing-like-this")) !== "no error", "pull of a missing image");
  },
  async "a mirror per registry, a registry without one"() {
    const url = t.registry, open = (registry) => webtux.openImageStore({ worker, registry, directory: "mirrors" });
    const pull = async (registry, image) => {
      const s = await open(registry);
      return s.pull(image).then((i) => i.name, (e) => `${e.code}: ${e.message}`).finally(() => s.close());
    };
    const map = { "docker.io": "http://127.0.0.1:1", "ghcr.io": `${url.replace("//", "//tabernetes:p%40ss@")}/ghcr.io` }, name = "library/busybox:1.37-musl";
    t.ok(await pull(map, `ghcr.io/${name}`) === `ghcr.io/${name}`, "the mirror of ghcr.io, with a login");
    const wrong = await pull({ "ghcr.io": `${url.replace("//", "//tabernetes:wrong@")}/ghcr.io` }, `ghcr.io/${name}-2`);
    t.ok(/^registry-denied.*401/.test(wrong) && !wrong.includes("wrong"), wrong);
    const down = await pull(map, "busybox");
    t.ok(/^registry-unreachable.*registry mirror unreachable/.test(down), down);
    // this one needs no mirror: it sends CORS headers
    const host = new URL(url).host;
    t.ok(await pull(map, `${host}/${name}`) === `${host}/${name}`, "from the registry itself");
    t.ok(await pull(({ domain }) => (domain === "quay.io" ? url : undefined), `quay.io/${name}`) === `quay.io/${name}`, "a function");
    for (const r of [undefined, { "ghcr.io": url }]) {
      const none = await pull(r, "busybox");
      t.ok(none.includes("no registry mirror for docker.io"), none);
    }
    const none = await pull(url, "registry.invalid/a/b:1");
    t.ok(none.includes("no registry mirror for registry.invalid"), none);
  },
  async "stdin, a signal, a program that is not there"() {
    const m = await t.boot(), c = await t.sh(m, "sleep 1000");
    const cat = await c.exec(["cat"], { stdin: true });
    await cat.stdin.write("hello ");
    await cat.stdin.write("world");
    await cat.stdin.end();
    t.ok(await cat.stdout.text() === "hello world" && (await cat.exited).code === 0, "cat");
    const sleep = await c.exec(["sleep", "1000"]);
    await sleep.kill("SIGTERM");
    t.ok((await sleep.exited).code === 143, "SIGTERM");
    const why = (...command) => c.exec(command).then(() => "no error", (e) => `${e.code} ${e.errno}`);
    const missing = [await why("/not/there"), await why("not-there"), await why("/etc/passwd")].join();
    t.ok(missing === "exec-failed ENOENT,exec-failed ENOENT,exec-failed EACCES", missing);
    const { code } = await c.stop({ timeoutMs: 100 });
    t.ok(code === 137 || code === 143, `stop: ${code}`);
    await m.close();
  },
  async "a terminal and its size"() {
    const m = await t.boot(), c = await t.sh(m, "sleep 1000");
    const p = await c.exec(["sh", "-c", "stty size; read x; stty size"], { tty: { rows: 30, cols: 100 }, stdin: true });
    const first = new TextDecoder().decode(await p.stdout.read());
    p.resize({ rows: 40, cols: 120 });
    await p.stdin.write("\n");
    const rest = await p.stdout.text();
    t.ok(first.includes("30 100") && rest.includes("40 120"), JSON.stringify([first, rest]));
    await m.close();
  },
  async "a slow reader holds the process up, nothing is lost"() {
    const m = await t.boot(), c = await t.sh(m, "head -c 20000000 /dev/zero; echo end >&2");
    await new Promise((r) => setTimeout(r, 2500));
    t.ok(await Promise.race([c.process.exited, "runs"]) === "runs", "it did not wait");
    let n = 0;
    for await (const b of c.process.stdout) { n += b.length; c.process.stdout.release(b); }
    t.ok(n === 20000000 && await c.process.stderr.text() === "end\n", `${n} bytes`);
    await m.close();
  },
  async "stderr arrives while nobody reads stdout"() {
    const m = await t.boot(), c = await t.sh(m, "head -c 100000 /dev/zero; sleep 0.2; echo err >&2; sleep 1000");
    const late = new Promise((r) => setTimeout(r, 2000, null)), b = await Promise.race([c.process.stderr.read(), late]);
    t.ok(b?.length === 4, "nothing came");
    await m.close();
  },
  async "volumes and files of a container"() {
    const m = await t.boot();
    await m.configure({ hostname: "box", volumes: { shared: {}, conf: { files: { "a/b": "text", "run.sh": { data: "echo ran", mode: 0o755 }, l: { symlink: "a/b" } } }, ram: { tmpfs: true, size: 65536 }, box: { image: t.busybox } } });
    const mounts = [{ volume: "shared", path: "/shared" }, { volume: "conf", path: "/conf", readOnly: true }, { volume: "ram", path: "/ram" }, { volume: "conf", subPath: "a", path: "/sub" }, { volume: "box", path: "/box", readOnly: true }];
    const a = await t.sh(m, "hostname; cat /conf/l /sub/b; /conf/run.sh; echo x 2> /dev/null > /conf/new || echo read-only; df -k /ram | tail -1; cmp /bin/busybox /box/bin/busybox && echo same; echo hi > /shared/f", { mounts });
    const out = await a.process.stdout.text();
    t.ok(/^box\ntexttextran\nread-only\ntmpfs +64 .*\nsame\n$/.test(out), JSON.stringify(out));
    // a container that comes later sees the same volume
    const b = await t.sh(m, "cat /shared/f", { mounts });
    t.ok(await b.process.stdout.text() === "hi\n", "the second container");
    const wrong = await t.code(m.create({ image: t.busybox, mounts: [{ volume: "no", path: "/x" }] }));
    t.ok(wrong === "invalid-options", wrong);
    await m.close();
  },
  async "connect to a port, a port that refuses, a half-closed connection"() {
    const m = await t.boot(), c = await t.sh(m, "nc -l -p 7000 -e sh -c 'cat; echo bye'");
    let conn;
    for (let i = 0; !conn; i++) conn = await m.network.connect(7000).catch((e) => { if (i > 50) throw e; });
    await conn.writable.write("hello ");
    await conn.writable.end();
    const text = await conn.readable.text();
    t.ok(text === "hello bye\n", JSON.stringify(text));
    await conn.closed;
    t.ok(await t.code(m.network.connect(7999)) === "connection-refused", "refused");
    await c.stop({ timeoutMs: 100 });
    await m.close();
  },
  async "machine to machine by name, past the page"() {
    const db = await t.boot(), app = await t.boot();
    const server = await t.sh(db, "while :; do head -c 3000000 /dev/zero | nc -l -p 5432; done");
    const asked = [];
    // an A record for every name
    const resolveDNS = async (q) => {
      let end = 12;
      while (q[end]) end += q[end] + 1;
      end += 5;
      const a = q[end - 3] === 1, r = new Uint8Array(end + (a ? 16 : 0));
      r.set(q.subarray(0, end));
      r.set([0x81, 0x80, 0, 1, 0, a ? 1 : 0, 0, 0, 0, 0], 2);
      if (a) r.set([0xc0, 12, 0, 1, 0, 1, 0, 0, 0, 5, 0, 4, 10, 0, 0, 2], end);
      return r;
    };
    await app.configure({ network: { ip: "10.0.0.3", gateway: "10.0.0.1", resolveDNS, routes: [{ cidr: "10.0.0.0/24", async connect({ ip, port }) {
      asked.push(`${ip}:${port}`);
      if (port !== 5432) return "refuse";
      const { port1, port2 } = new MessageChannel();
      await db.network.connect(port, { channel: port1 });
      return port2;
    } }] } });
    await new Promise((r) => setTimeout(r, 300));
    const c = await t.sh(app, "nc db 5432 < /dev/null | wc -c; nc -w 5 db 81 < /dev/null || echo refused");
    const out = await c.process.stdout.text();
    t.ok(out === "3000000\nrefused\n" && asked[0] === "10.0.0.2:5432", JSON.stringify([out, asked]));
    await server.stop({ timeoutMs: 100 });
    await Promise.all([db.close(), app.close()]);
  },
};

const bench = {
  // what a page waits for: the medians of 5
  async calls() {
    const times = { boot: [], run: [], exec: [], connect: [] }, timed = async (k, f) => { const s = performance.now(), r = await f(); times[k].push(performance.now() - s); return r; };
    for (let i = 0; i < 5; i++) {
      const m = await timed("boot", () => t.boot());
      const c = await timed("run", async () => { const x = await t.sh(m, "echo hi; nc -lk -p 7000 -e cat"); await x.process.stdout.read(); return x; });
      for (let j = 0; j < 3; j++) await timed("exec", async () => { const p = await c.exec(["true"]); await p.exited; });
      await timed("connect", async () => { const x = await m.network.connect(7000); await x.writable.write("x"); await x.readable.read(); x.abort(); });
      await m.close();
    }
    return Object.entries(times).map(([k, a]) => `${k} ${a.sort((x, y) => x - y)[a.length >> 1].toFixed(1)} ms`).join(", ");
  },
  async "stdout, 256 MiB to the page"() {
    const n = 256 << 20, m = await t.boot(), c = await t.sh(m, "sleep 1000"), p = await c.exec(["dd", "if=/dev/zero", "bs=64k", `count=${n / 65536}`]);
    const s = performance.now();
    let got = 0;
    for (let b; (b = await p.stdout.read()); p.stdout.release(b)) got += b.length;
    const ms = performance.now() - s;
    await m.close();
    if (got !== n) throw new Error(`${got} bytes`);
    return { ms, bytes: n };
  },
  "stdout, 256 MiB in the worker": () => t.direct({ out: 256 << 20, input: 0 }),
  async "stdin, 128 MiB from the page"() {
    const n = 128 << 20, m = await t.boot(), c = await t.sh(m, "sleep 1000"), p = await c.exec(["sh", "-c", "cat > /dev/null"], { stdin: true });
    const s = performance.now(), chunk = new Uint8Array(256 << 10);
    for (let i = 0; i < n; i += chunk.length) await p.stdin.write(chunk);
    await p.stdin.end();
    await p.exited;
    const ms = performance.now() - s;
    await m.close();
    return { ms, bytes: n };
  },
  "stdin, 128 MiB in the worker": () => t.direct({ out: 0, input: 128 << 20 }),
};

(async () => {
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { page, close } = await launch();
  page.on("pageerror", (e) => console.log(`[pageerror] ${e.message}`));
  if (process.env.VERBOSE) page.on("console", (m) => console.log(`[${m.type()}] ${m.text()}`));
  await page.goto(`http://localhost:${server.address().port}/vm/test/browser/api.html`);
  await page.waitForFunction(() => globalThis.webtux);
  // a function of this file, in the page
  const run = (f, ...args) => page.evaluate(`(${f.toString().replace(/^async ("[^"]*"|\w+)(?=\()/, "async function")})(${args.map((a) => JSON.stringify(a)).join(", ")})`);
  await run(setup, registry);
  let failed = 0;
  const only = process.argv[2] === "bench" ? bench : checks;
  if (only === bench) {
    for (const [name, f] of Object.entries(bench).filter(([n]) => n.startsWith(process.argv[3] ?? ""))) {
      const rounds = [];
      for (let i = 0; i < (name === "calls" ? 1 : Number(process.env.ROUNDS ?? 5)); i++) {
        const before = cpu(), r = await run(f);
        if (typeof r === "string") { console.log(r); break; }
        rounds.push({ rate: r.bytes / 2 ** 20 / r.ms * 1000, cpu: (cpu() - before) / (r.bytes / 2 ** 20) });
      }
      const median = (k) => rounds.map((r) => r[k]).sort((x, y) => x - y)[rounds.length >> 1];
      if (rounds.length) console.log(`${name}: ${median("rate").toFixed(0)} MiB/s, ${median("cpu").toFixed(2)} ms of CPU per MiB (boot included)`);
    }
    await close();
    process.exit(0);
  }
  for (const [name, f] of Object.entries(only)) {
    const s = Date.now();
    let timer;
    try {
      await Promise.race([run(f), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("timeout")), 60000); })]);
      console.log(`pass  ${name} (${((Date.now() - s) / 1000).toFixed(1)} s)`);
    } catch (e) {
      failed++;
      console.log(`FAIL  ${name}: ${e.message.split("\n").slice(0, 3).join(" ")}`);
    }
    clearTimeout(timer);
  }
  await close();
  server.close();
  console.log(failed ? `${failed} failed` : "all passed");
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
