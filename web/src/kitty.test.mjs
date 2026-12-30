import assert from "node:assert/strict";
import { test } from "node:test";
import { kitty, kittyRows } from "./kitty.ts";

const plain = (s) => s.replace(/\x1b\[[\d;]*m/g, "");
const lines = [{ label: "Ready", text: "in \x1b[1m1.1\x1b[0m s" }, { label: "Version", text: "Tabernetes dev" }, { label: "Source", text: "https://github.com/jkroepke/tabernetes" }];

test("the lines stand beside the kitty, in the middle", () => {
  const out = kitty(lines, 80).map(plain);
  assert.equal(out.length, kittyRows().length);
  assert.equal(out[0].length, 2 + 13); // no text in the first row
  assert.equal(out[1].slice(2 + 13), "   Ready    in 1.1 s");
  assert.match(out[2], /Version {2}Tabernetes dev$/);
  assert.match(out[3], /Source {3}https:\/\/github\.com\/jkroepke\/tabernetes$/);
  // all rows of the kitty are equally wide
  assert.equal(new Set(kittyRows().map((r) => plain(r).length)).size, 1);
});

test("a narrow terminal gets only the lines", () => {
  assert.deepEqual(kitty(lines, 40).map(plain), ["Ready    in 1.1 s", "Version  Tabernetes dev", "Source   https://github.com/jkroepke/tabernetes"]);
});
