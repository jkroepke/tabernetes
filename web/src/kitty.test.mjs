import assert from "node:assert/strict";
import { test } from "node:test";
import { kitty, kittyRows } from "./kitty.ts";

const plain = (s) => s.replace(/\x1b\[[\d;]*m/g, "");
const lines = [{ label: "Ready", text: "in \x1b[1m1.1\x1b[0m s" }, { label: "Version", text: "Tabernetes dev" }, { label: "Source", text: "https://github.com/jkroepke/tabernetes" }];

test("the kitty peeks over a tab with the lines in it", () => {
  const out = kitty("\x1b[1mtab-1\x1b[0m", lines, 80).map(plain);
  const rows = kittyRows().length;
  assert.equal(out.length, rows + 2 + lines.length);
  assert.match(out[rows], /^ {2}╭─ tab-1 ─+▀▀─{5}▀▀─+╮$/);
  assert.deepEqual(out.slice(rows + 1, -1), [
    "  │ Ready    in 1.1 s                               │",
    "  │ Version  Tabernetes dev                         │",
    "  │ Source   https://github.com/jkroepke/tabernetes │",
  ]);
  assert.match(out.at(-1), /^ {2}╰─+╯$/);
  // all lines of the tab are equally wide, and the kitty ends inside of it
  assert.equal(new Set(out.slice(rows).map((l) => l.length)).size, 1);
  assert.ok(out.slice(0, rows).every((l) => l.length < out[rows].length));
  // the paws are under the kitty
  const paw = out[rows].indexOf("▀▀");
  assert.equal(out[rows - 1][paw], "▀");
});

test("a narrow terminal gets only the lines", () => {
  assert.deepEqual(kitty("tab-1", lines, 40).map(plain), ["Ready    in 1.1 s", "Version  Tabernetes dev", "Source   https://github.com/jkroepke/tabernetes"]);
});
