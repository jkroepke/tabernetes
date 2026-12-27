// node --test web/src/proxyhost.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { parse } from "./proxyhost.js";

test("the argument of proxy", () => {
  for (const [arg, want] of Object.entries({
    "8080": "8080/",
    "localhost:8080/a?b#c": "8080/a?b#c",
    "https://localhost:8443": "https:8443/",
    "10.0.2.1": "10.0.2.1:80/",
    "10.0.2.1:443": "https:10.0.2.1:443/",
    "100.80.1.1:30080/x": "100.80.1.1:30080/x",
    "http://Web.example.com": "web.example.com:80/",
    "https://web.example.com/login": "https:web.example.com:443/login",
  })) {
    const { target, path } = parse(arg);
    assert.equal(`${target}/${path}`, want, arg);
  }
  for (const arg of ["", "0", "65536", "ftp://a", "http://", "[::1]:80", "a:b", "10.0.2.1:0"]) assert.equal(parse(arg), null, arg);
});
