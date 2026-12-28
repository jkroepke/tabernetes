// node --test web/src/relay.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { connection, DEFAULT_STUN, stunFlag, turnOption } from "./relay.ts";

const server = { urls: "turn:turn.example.com:3478", username: "user", credential: "password" };

test("turn is a server, a list or a URL that answers with them", () => {
  globalThis.location = { href: "https://page.example.com/lab/" };
  assert.equal(turnOption(undefined), undefined);
  assert.equal(turnOption(false), undefined);
  assert.deepEqual(turnOption(server), [server]);
  assert.deepEqual(turnOption([server, { urls: ["stun:stun.example.com"] }]), [server, { urls: ["stun:stun.example.com"] }]);
  assert.equal(turnOption("/turn"), "https://page.example.com/turn");
  assert.equal(turnOption(new URL("https://turn.example.com/login")), "https://turn.example.com/login");
});

test("a TURN server without a login, or with another URL, is a mistake", () => {
  assert.throws(() => turnOption("turn:turn.example.com:3478"), /needs a login/);
  assert.throws(() => turnOption({ urls: "turns:turn.example.com" }), /username and credential/);
  assert.throws(() => turnOption({ ...server, urls: "https://turn.example.com" }), /urls has to be/);
  assert.throws(() => turnOption({}), /urls has to be/);
});

test("a connection gets the STUN and TURN servers of the page", () => {
  let config;
  globalThis.RTCPeerConnection = class { constructor(c) { config = c; } };
  connection({ stun: DEFAULT_STUN });
  assert.deepEqual(config.iceServers, [{ urls: DEFAULT_STUN }]);
  connection({ stun: "stun:stun.example.com", turn: [server] });
  assert.deepEqual(config.iceServers, [{ urls: "stun:stun.example.com" }, server]);
  connection({ stun: "", turn: [server] });
  assert.deepEqual(config.iceServers, [server]);
});

test("the docker command has the STUN server of the page, if it is not the default", () => {
  assert.equal(stunFlag(DEFAULT_STUN), "");
  assert.equal(stunFlag(""), " --stun=");
  assert.equal(stunFlag("stun:stun.example.com:3478"), " --stun=stun:stun.example.com:3478");
  assert.equal(stunFlag("stun:[2001:db8::1]:3478"), " --stun='stun:[2001:db8::1]:3478'");
});
