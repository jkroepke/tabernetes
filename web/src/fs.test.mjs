import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { createFS } from "./fs.ts";

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

// serve answers fetch() from files {url: text} and returns the URLs asked for.
function serve(files) {
  const asked = [];
  globalThis.fetch = async (url) => {
    asked.push(url);
    return url in files ? new Response(files[url]) : new Response("", { status: 404 });
  };
  return asked;
}
const call = (fs, name, ...args) => new Promise((ok, fail) => { fs[name](...args, (err, res) => (err ? fail(err) : ok(res))); });
async function cat(fs, path) {
  const fd = await call(fs, "open", path, 0, 0), b = new Uint8Array(1000);
  const n = await call(fs, "read", fd, b, 0, b.length, null);
  await call(fs, "close", fd);
  return new TextDecoder().decode(b.subarray(0, n));
}

const list = [
  { path: "k8s/a.yaml", mode: 0o644, size: 2, remote: "https://a/a" },
  { path: "k8s/b.yaml", mode: 0o644, size: 2, remote: "https://a/b" },
  { path: "k8s/large", mode: 0o644, size: 200_000, remote: "https://a/large" },
  { path: "run.sh", mode: 0o755, size: 3, remote: "https://a/run" },
];

test("a remote file comes when it is opened, with its neighbours", async () => {
  const fs = createFS();
  const asked = serve({ "https://a/a": "a\n", "https://a/b": "b\n" });
  fs.placeRemote("/r", list);
  assert.deepEqual(await call(fs, "readdir", "/r"), ["k8s", "run.sh"]);
  const st = await call(fs, "stat", "/r/run.sh");
  assert.equal(st.size, 3);
  assert.equal(st.mode & 0o777, 0o755);
  assert.deepEqual(asked, []);
  assert.ok(fs.isRemote("/r/k8s/a.yaml"));
  assert.equal(await cat(fs, "/r/k8s/a.yaml"), "a\n");
  assert.ok(!fs.isRemote("/r/k8s/a.yaml"));
  assert.equal(await cat(fs, "/r/k8s/b.yaml"), "b\n");
  assert.deepEqual(asked.sort(), ["https://a/a", "https://a/b"]);
});

test("a remote file that does not come is an error, and the next try can work", async () => {
  const fs = createFS();
  serve({});
  fs.placeRemote("/r", list);
  await assert.rejects(cat(fs, "/r/k8s/a.yaml"), { code: "EIO" });
  serve({ "https://a/a": "a\n" });
  assert.equal(new TextDecoder().decode(await fs.readFile("/r/k8s/a.yaml")), "a\n");
});

test("a program that overwrites a remote file does not wait for it", async () => {
  const fs = createFS();
  const asked = serve({});
  fs.placeRemote("/r", list);
  fs.writeFileSync("/r/k8s/a.yaml", "mine");
  assert.equal(await cat(fs, "/r/k8s/a.yaml"), "mine");
  assert.deepEqual(asked, []);
});

test("a reload keeps a remote file without its content", async () => {
  const kept = new Map();
  const persist = { prefix: "/root", skip: [], save: async (put, del) => { for (const r of put) kept.set(r.path, r); for (const p of del) kept.delete(p); } };
  const fs = createFS({ persist });
  fs.placeRemote("/root/r", list);
  await new Promise((ok) => { setTimeout(ok, 400); }); // changes are saved a moment later
  assert.equal(kept.get("/root/r/k8s/a.yaml").data, undefined);
  const next = createFS({ persist });
  next.mkdirSync("/root");
  next.restore([...kept.values()].sort((a, b) => (a.path < b.path ? -1 : 1))); // as IndexedDB gives them
  serve({ "https://a/a": "a\n" });
  assert.equal((await call(next, "stat", "/root/r/k8s/a.yaml")).size, 2);
  assert.equal(await cat(next, "/root/r/k8s/a.yaml"), "a\n");
});

test("a new directory with files in it is saved once", async () => {
  const puts = [], fs = createFS({ persist: { prefix: "/root", skip: [], save: async (put) => { puts.push(...put.map((r) => r.path)); } } });
  fs.mkdirSync("/root/a/b/c");
  fs.writeFileSync("/root/a/b/c/f", "x");
  fs.writeFileSync("/root/a/g", "x");
  await new Promise((ok) => { setTimeout(ok, 400); });
  assert.deepEqual(puts.sort(), ["/root/a", "/root/a/b", "/root/a/b/c", "/root/a/b/c/f", "/root/a/g"]);
});
