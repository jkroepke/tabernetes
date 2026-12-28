import test from "node:test";
import assert from "node:assert/strict";
import { unpackFile, unpacker } from "./unpacker.ts";

// a worker that gives back what it gets, when the test lets it
const workers = [];
globalThis.Worker = class {
  constructor() { this.jobs = []; workers.push(this); }
  postMessage(b) { this.jobs.push(b); }
  terminate() { this.ended = true; }
  answer() { const b = this.jobs.shift(); this.onmessage({ data: b[0] ? { out: b } : { error: "zstd: bad" } }); }
};
const bytes = (n) => new Uint8Array([n]);

test("two users share the workers, and the last one ends them", async () => {
  const a = unpacker("u", 1), b = unpacker("u", 2);
  assert.equal(workers.length, 2);
  const one = b.unpack(bytes(1)), two = a.unpack(bytes(2));
  assert.deepEqual(workers.map((w) => w.jobs.length), [1, 1], "the second file goes to the idle worker");
  workers.forEach((w) => w.answer());
  assert.deepEqual([(await one)[0], (await two)[0]], [1, 2]);
  b.end();
  assert.ok(!workers.some((w) => w.ended));
  a.end();
  assert.ok(workers.every((w) => w.ended));
});

test("an error of the worker", async () => {
  const { unpack } = unpacker("v", 1), bad = unpack(bytes(0));
  workers.at(-1).answer();
  await assert.rejects(bad, /bad/);
});

test("unpackFile keeps its worker for a moment, and ends it also when there is no file", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  globalThis.fetch = async () => new Response("", { status: 404, statusText: "Not Found" });
  await assert.rejects(unpackFile("w")("http://localhost/x.zst"), /404 Not Found/);
  const before = workers.length, { end } = unpacker("w", 1);
  end();
  assert.ok(workers.length === before && !workers.at(-1).ended);
  t.mock.timers.tick(2000);
  assert.ok(workers.at(-1).ended);
});
