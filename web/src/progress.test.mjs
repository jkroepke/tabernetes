import assert from "node:assert/strict";
import test from "node:test";
import { progressLine } from "./progress.js";

const plain = (s) => s.replace(/\x1b\[\d*[a-zA-Z]|\r/g, "");
const what = ["downloading the node image", "downloading"], MB = 2 ** 20;

test("the row of a download fits into the terminal", () => {
  assert.equal(plain(progressLine(100, what, 90 * MB, 180 * MB)), `downloading the node image [${"#".repeat(15)}${" ".repeat(15)}] 90.0/180.0 MB`);
  assert.equal(plain(progressLine(100, what, MB, 0)), `downloading the node image [${" ".repeat(30)}] 1.0 MB`);
  for (let cols = 30; cols < 120; cols++) assert.ok(plain(progressLine(cols, what, 90 * MB, 180 * MB)).length < cols, String(cols));
});
