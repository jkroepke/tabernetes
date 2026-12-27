import assert from "node:assert/strict";
import { test } from "node:test";
import { bootLog } from "./bootlog.js";

// what the terminal shows: \r and the clear of the line start a line again
const screen = (out) => out.replace(/[^\n]*\r\x1b\[K/g, "").replace(/\x1b\[\d*m/g, "").split("\r\n");
const log = (cols = 80) => {
  let out = "", t = 0;
  const l = bootLog((s) => { out += s; }, () => (++t / 10).toFixed(1), () => cols);
  return { ...l, lines: () => screen(out) };
};

test("a step is done when the next one comes", () => {
  const l = log();
  l.step("starting etcd");
  assert.deepEqual(l.lines(), ["[ .... ] Starting etcd"]);
  l.step("starting kube-apiserver");
  assert.deepEqual(l.lines(), ["[  OK  ] Started etcd (0.1s)", "[ .... ] Starting kube-apiserver"]);
  l.end();
  assert.deepEqual(l.lines(), ["[  OK  ] Started etcd (0.1s)", "[  OK  ] Started kube-apiserver (0.2s)", ""]);
});

test("facts and warnings", () => {
  const l = log();
  l.step("downloaded WebAssembly");
  l.step("the saved cluster is broken, starting a new one");
  l.end();
  l.step("starting late"); // after the prompt nothing is written again
  assert.deepEqual(l.lines(), ["[  OK  ] Downloaded WebAssembly (0.1s)", "[ WARN ] The saved cluster is broken, starting a new one (0.2s)", "[  OK  ] Starting late (0.3s)", ""]);
});

test("a running step does not wrap", () => {
  const l = log(20);
  l.step("registering this tab as the node tab-1");
  assert.equal(l.lines()[0].length, 19);
  l.end();
  assert.equal(l.lines()[0], "[  OK  ] Registered this tab as the node tab-1 (0.1s)");
});
