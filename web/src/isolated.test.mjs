// node --test web/src/isolated.test.mjs
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { isolatedWorkers } from "./isolated.js";

// a page, whose frames do what does() says: "isolated", "load" without a word (the policy of the page
// forbids the frame), or nothing
function page(t, does) {
  const frames = [], events = new EventTarget(), locks = new Map();
  class Frame extends EventTarget {
    style = {};
    contentWindow = {};
    messages = [];
    remove() { this.removed = true; }
  }
  const set = (o, name, value) => {
    const old = Object.getOwnPropertyDescriptor(o, name);
    Object.defineProperty(o, name, { configurable: true, writable: true, value });
    t.after(() => (old ? Object.defineProperty(o, name, old) : delete o[name]));
  };
  set(globalThis, "addEventListener", events.addEventListener.bind(events));
  set(navigator, "locks", { request: (name, { signal }, granted) => new Promise((resolve, reject) => {
    locks.set(name, () => resolve(granted()));
    signal.addEventListener("abort", () => reject(signal.reason));
  }) });
  set(globalThis, "document", { createElement: () => new Frame(), body: { append(frame) {
    frames.push(frame);
    const how = does(frames.length);
    if (how === "isolated") {
      const { port1, port2 } = new MessageChannel(), lock = `lock ${frames.length}`;
      frame.port = port1;
      port1.onmessage = ({ data }) => frame.messages.push(data);
      port1.unref();
      t.after(() => port1.close());
      frame.dies = () => locks.get(lock)();
      events.dispatchEvent(Object.assign(new Event("message"), { source: frame.contentWindow, data: { type: "tabernetes-isolated", isolated: true, lock }, ports: [port2] }));
    }
    if (how) frame.dispatchEvent(new Event("load"));
  } } });
  mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => mock.timers.reset());
  const start = isolatedWorkers({ scope: "/proxy/", hello: async () => {} }), errors = [];
  return {
    frames, errors,
    start(name) {
      const { port1, port2 } = new MessageChannel();
      t.after(() => port1.close());
      return start(`${name}.js`, "kernel.wasm", port2, (e) => errors.push(`${name}: ${e.message}`));
    },
  };
}
const settle = () => new Promise((r) => setImmediate(() => setImmediate(r)));

test("machines share a frame, which stays for a while after the last one", async (t) => {
  const { frames, errors, start } = page(t, () => "isolated");
  const [one, two] = await Promise.all([start("one"), start("two")]);
  await settle();
  const [frame] = frames;
  assert.equal(frame.src, "/proxy/isolated");
  assert.deepEqual(frame.messages.map(({ id, url, kernelURL }) => [id, url, kernelURL]), [[1, "one.js", "kernel.wasm"], [2, "two.js", "kernel.wasm"]]);
  frame.port.postMessage({ id: 2, error: { message: "boom" } });
  await settle();
  assert.deepEqual(errors, ["two: boom"]);
  one();
  two();
  two();
  await settle();
  assert.deepEqual(frame.messages.slice(2).map((m) => m.id), [1, 2]);
  mock.timers.tick(59000);
  const three = await start("three");
  mock.timers.tick(120000);
  assert.ok(!frame.removed);
  three();
  mock.timers.tick(60000);
  assert.ok(frame.removed);
  await start("four");
  assert.equal(frames.length, 2);
});

test("the process of the frame ends: all machines end, and the next one gets another frame", async (t) => {
  const { frames, errors, start } = page(t, () => "isolated");
  const end = await start("one");
  await start("two");
  frames[0].dies();
  assert.deepEqual(errors, ["one", "two"].map((name) => `${name}: the browser ended the process of the VM`));
  assert.ok(frames[0].removed);
  await start("three");
  end();
  mock.timers.tick(120000);
  assert.deepEqual([frames.length, frames[1].removed, errors.length], [2, undefined, 2]);
});

test("a page that forbids the frame is asked once", async (t) => {
  const { frames, start } = page(t, () => "load");
  const one = start("one");
  await settle();
  mock.timers.tick(1000);
  assert.equal(await one, null);
  assert.equal(await start("two"), null);
  assert.deepEqual(frames.map((f) => f.removed), [true]);
});

test("a frame that does not come is tried again", async (t) => {
  const { frames, start } = page(t, (n) => n > 1 && "isolated");
  const one = start("one");
  await settle();
  mock.timers.tick(15000);
  assert.equal(await one, null);
  assert.equal(typeof await start("two"), "function");
  assert.deepEqual(frames.map((f) => f.removed), [true, undefined]);
});
