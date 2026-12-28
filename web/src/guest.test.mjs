import assert from "node:assert/strict";
import test from "node:test";

import { browserOf } from "../../ctab/browser.ts";
import { invitation, joinLink, ownFiles } from "./guest.ts";

test("the browser, for the OS image of a guest and the name of the computer in a pod", () => {
  const mac = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)", win = "Mozilla/5.0 (Windows NT 10.0; Win64; x64)";
  for (const [want, userAgent, platform] of [
    ["Safari 27.0 on macOS", `${mac} Version/27.0 Safari/605.1.15`],
    ["Safari 27.3 on iPhone", "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.3 Mobile/15E148 Safari/604.1"],
    ["Chrome 159 on macOS", `${mac} Chrome/159.0.0.0 Safari/537.36`, "macOS"],
    ["Edge 137 on Windows", `${win} AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36 Edg/137.0.0.0`, "Windows"],
    ["Edge 137 on Android", "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Mobile Safari/537.36 EdgA/137.0.0.0"],
    ["Firefox 153 on Windows", `${win.slice(0, -1)}; rv:153.0) Gecko/20100101 Firefox/153.0`],
  ]) assert.equal(browserOf({ userAgent, userAgentData: platform && { platform } }), want);
});

test("the link", () => {
  const key = "abcdefghijklmnopqrstu-";
  assert.deepEqual(invitation(new URL(joinLink("https://example.com/k8s/?a=1", key)).hash), { key, relay: "https://ntfy.sh" });
  assert.deepEqual(invitation(new URL(joinLink("https://example.com/#x", key, "https://relay.example.com")).hash), { key, relay: "https://relay.example.com" });
  for (const hash of ["", "#run=ls", "#join=short", `#join=${key}&relay=http://relay.example.com`]) assert.equal(invitation(hash), null);
});

test("a guest runs only the files of its own page and opens no volumes of its browser", () => {
  const m = { type: "start", kernelURL: "https://evil.example.com/", cpus: 4, node: {}, config: { volumes: { data: { pv: "pv-1", files: [] } } } };
  const own = { kernelURL: "/vm", cpuURL: "/cpu", initURL: "/init" };
  assert.deepEqual(ownFiles(own)({ m }).m, { type: "start", ...own, cpus: 1, node: undefined, config: { volumes: { data: { files: [] } } } });
});
