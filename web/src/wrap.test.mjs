import assert from "node:assert/strict";
import test from "node:test";
import { wrap } from "./wrap.js";

test("wrap breaks between words", () => {
  assert.deepEqual(wrap("one two three", 20), ["one two three"]);
  assert.deepEqual(wrap("one two three", 13), ["one two three"]);
  assert.deepEqual(wrap("one two three", 12), ["one two", "three"]);
  assert.deepEqual(wrap("", 10), [""]);
  assert.deepEqual(wrap("a-very-long-word b", 5), ["a-very-long-word", "b"]);
});

test("wrap keeps the indent and the colors", () => {
  assert.deepEqual(wrap("  one two  three", 9), ["  one two", "  three"]);
  assert.deepEqual(wrap("\x1b[1mone\x1b[0m two three", 7), ["\x1b[1mone\x1b[0m two", "three"]);
});
