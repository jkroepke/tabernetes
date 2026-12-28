// node --test web/src/socket.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { apiWebSocket } from "./api.ts";
import { clusterWebSocket } from "./fetch.ts";

// a WebSocket class whose server echoes, and closes on "bye"
function server() {
  const seen = [], running = new Set();
  const api = (r, port, gone) => {
    seen.push(r);
    running.add(gone);
    port.onmessage = ({ data }) => {
      if (data === null) port.close();
      else if (data.close) port.postMessage({ close: true, code: data.code ?? 1005, reason: data.reason, error: "" });
      else if (data === "bye") port.postMessage({ close: true, code: 4001, reason: "enough", error: "" });
      else port.postMessage(typeof data === "string" ? data : new Uint8Array(data));
    };
    if (r.path === "/no") port.postMessage({ close: true, code: 1006, reason: "", error: "pods \"no\" not found" });
    else if (r.path !== "/slow") port.postMessage({ open: true, protocol: r.protocols[0] });
    return () => running.delete(gone);
  };
  return { seen, running, WebSocket: apiWebSocket(async () => api) };
}
const event = (ws, type) => new Promise((resolve) => { ws.addEventListener(type, resolve, { once: true }); });

test("messages in both directions, in order", async () => {
  const { seen, running, WebSocket } = server();
  const ws = new WebSocket("wss://kubernetes.default.svc/api/v1/x?a=1&a=2", ["v5.channel.k8s.io", "v4.channel.k8s.io"]);
  assert.throws(() => ws.send("early"), { name: "InvalidStateError" });
  ws.binaryType = "arraybuffer";
  await event(ws, "open");
  assert.deepEqual([ws.readyState, ws.protocol, seen[0].path, seen[0].protocols.length], [WebSocket.OPEN, "v5.channel.k8s.io", "/api/v1/x?a=1&a=2", 2]);
  const got = [];
  ws.onmessage = ({ data }) => got.push(typeof data === "string" ? data : [...new Uint8Array(data)].join());
  const bytes = new Uint8Array([9, 1, 2, 9]);
  ws.send(new Blob([bytes]));
  ws.send(bytes.subarray(1, 3));
  bytes.fill(0);
  ws.send("text");
  ws.send("bye");
  const { code, reason, wasClean } = await event(ws, "close");
  assert.deepEqual([got, code, reason, wasClean, ws.readyState, running.size], [["9,1,2,9", "1,2", "text"], 4001, "enough", true, 3, 0]);
  ws.send("late"); // as in the browser: nothing happens
});

test("close of the page", async () => {
  const { WebSocket } = server();
  const ws = new WebSocket("/api", "a");
  await event(ws, "open");
  assert.throws(() => ws.close(1001), { name: "InvalidAccessError" });
  ws.close(3000, "done");
  assert.equal(ws.readyState, WebSocket.CLOSING);
  assert.equal((await event(ws, "close")).code, 3000);
  const early = new WebSocket("/slow");
  early.close();
  assert.equal((await event(early, "close")).code, 1006);
});

test("errors", async () => {
  const { running, WebSocket } = server();
  for (const bad of ["wss://example.com/api", "ws://kubernetes.default.svc/", "wss://["]) assert.throws(() => new WebSocket(bad), { name: "SyntaxError" }, bad);
  const no = new WebSocket("/no");
  assert.match((await event(no, "error")).message, /pods "no" not found/);
  const ws = new WebSocket("/api", "a");
  await event(ws, "open");
  for (const gone of running) gone();
  assert.equal(ws.readyState, WebSocket.CLOSED);
  const Broken = apiWebSocket(async () => { throw new Error("no cluster"); });
  assert.match((await event(new Broken("/api"), "error")).message, /no cluster/);
});

test("a server in the cluster", async () => {
  const seen = [];
  let port;
  const WebSocket = clusterWebSocket(async () => (r, p) => { port = p; seen.push(r); port.postMessage({ open: true, protocol: "" }); });
  for (const [address, url, target] of [["ws://web.example.com/a?b", "ws://web.example.com/a?b", "web.example.com:80"], [new URL("https://10.0.2.1/"), "wss://10.0.2.1/", "https:10.0.2.1:443"], ["ws://localhost:8080", "ws://localhost:8080/", "8080"]]) {
    const ws = new WebSocket(address);
    await event(ws, "open");
    const { type, target: to, path } = seen.at(-1);
    assert.deepEqual([ws.url, type, to, path], [url, "tabernetes-socket", target, `/${url.split("/").slice(3).join("/")}`]);
    port.close();
  }
  for (const bad of ["/a", "ftp://a/", "ws://[::1]/"]) assert.throws(() => new WebSocket(bad), { name: "SyntaxError" }, bad);
});
