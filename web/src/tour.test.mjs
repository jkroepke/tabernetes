// node --test web/src/tour.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { linkTo, linked } from "./tour.js";

test("a link brings its command lines", () => {
  const commands = [
    "kubectl apply -f https://k8s.io/examples/application/deployment.yaml",
    "kubectl get pods -o jsonpath='{.items[*].metadata.name}' | tr ' ' '\\n'",
    "echo $((1 + 2)) 100% & echo ü",
  ];
  const link = linkTo("https://example.com/page/?a=b#x", commands);
  assert.ok(link.startsWith("https://example.com/page/#run=kubectl+apply+-f+https://k8s.io/examples/application/deployment.yaml&run="));
  assert.ok(!/['() ]/.test(link), link);
  assert.deepEqual(linked(new URL(link).hash), commands);
});

test("nothing in a link can hide a part of a command", () => {
  assert.deepEqual(linked("#run=echo+a%0Aecho+b%1b[2K%E2%80%AEc&run=%20&run="), ["echo a echo b [2K c"]);
  assert.deepEqual(linked("#a-heading"), []);
  assert.deepEqual(linked(""), []);
});
