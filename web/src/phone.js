// A phone as a node of the cluster (join --phone). The phone opens a link, the QR
// code, and becomes the node phone-<n>. It is a node like a tab (bridge.js): its
// kubelet runs in the Go of the control plane, and only the VMs of its pods run on
// the phone. The messages of a session go over a WebRTC data channel (wire.js), and
// a tab of the computer stands between: it is the tab side of the session.
//
//   shared worker <-- MessagePorts --> tab of the computer <-- WebRTC --> phone
//
// The phone gets only the workers of its pods to run. What it sends reaches
// nothing but their ports: no shell, no API and no token of an admin.
//
// The link has a key in its fragment, which no server sees. The offer of the phone
// and the answer go through the relay (relay.js), sealed with that key, on a topic
// made from it. The key is for one phone: once that joined, the tab forgets the key and
// gives the phone a new one, with which it comes back after a lost connection or a
// reload. iOS stops the page when the phone is locked, so this happens often.
import { relay as relayWorker } from "./bridge.js";
import { DEFAULT_RELAY, b64url, exchange, gatheringComplete, listen } from "./relay.js";
import { preload, takeWorker, unsupported } from "./vm.js";
import { wire } from "./wire.js";

const VERSION = typeof TABERNETES_VERSION === "string" ? TABERNETES_VERSION : "dev";
const PARAM = "phone";

const newKey = () => b64url(crypto.getRandomValues(new Uint8Array(16)));
const topicOf = async (key) => `tabernetes-${b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`phone ${key}`))).subarray(0, 18))}`;
const rtc = (stun) => new RTCPeerConnection({ iceServers: stun ? [{ urls: stun }] : [] });

// phoneLink is the link to page that makes the phone that opens it a node.
export function phoneLink(page, key, relay = DEFAULT_RELAY) {
  const url = new URL(page);
  url.hash = new URLSearchParams({ [PARAM]: key, ...(relay === DEFAULT_RELAY ? {} : { relay }) }).toString();
  return url.href;
}

// invitation returns what such a link has in its fragment, {key, relay}, or null.
export function invitation(hash) {
  const q = new URLSearchParams(hash.slice(1)), key = q.get(PARAM), relay = q.get("relay") ?? DEFAULT_RELAY;
  if (!key || !/^[\w-]{22}$/.test(key)) return null;
  try {
    const { protocol, hostname } = new URL(relay);
    if (protocol !== "https:" && hostname !== "localhost" && hostname !== "127.0.0.1") return null;
  } catch { return null; }
  return { key, relay };
}

// ---- the computer ----

// invitePhone waits for a phone. open(port, cfg) opens a session (serveTab in bridge.js) and
// resolves to the name of its node, leave(name) removes the node. vm: the options of
// vmAPI, only what can go to the shared worker. changed({state, name, pc}) tells what happens:
// "connecting", "joined", "gone" (it may come back), "removed" (close) or "refused" (with error). It resolves to {url, close} once the relay is there.
export async function invitePhone({ page, relay, stun, vm, open, leave, changed = () => {} }) {
  let stop = () => {}, closed = false, now = null; // the phone: {pc, wire, name}
  const end = (phone, state = "gone", bye = false) => {
    if (!phone || phone.ended) return;
    phone.ended = true;
    if (bye) phone.wire?.send({ t: "bye" });
    phone.wire?.close();
    if (bye) setTimeout(() => phone.pc.close(), 500); // the message is on its way
    else phone.pc.close();
    if (phone.name) leave(phone.name);
    if (now === phone) now = null;
    if (state) changed({ state, name: phone.name });
  };

  // hello: the phone says what it is, and gets its session.
  const hello = async (phone, m) => {
    if (phone.greeted) return;
    phone.greeted = true;
    const refuse = (error) => { phone.wire.send({ t: "refused", error }); changed({ state: "refused", error }); };
    if (m.version !== VERSION) {
      refuse(`the page on the phone is Tabernetes ${m.version}, the one on the computer ${VERSION}: reload both`);
      return;
    }
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = ({ data }) => {
      if (phone.ended) return;
      if (data.t === "spawn") phone.wire.send({ t: "spawn", p: data.p, d: data.d });
      else if (data.t === "hcall") port1.postMessage({ t: "hret", seq: data.seq, e: "not on a phone" });
    };
    try {
      phone.name = await open(port2, {
        vm: { ...vm, version: String(m.kernel), unsupported: String(m.unsupported), several: false, noSpare: true },
        phone: { cpus: Math.min(Math.max(Math.trunc(m.cpus) || 1, 1), 64), browser: String(m.browser).slice(0, 80) },
      });
      if (phone.ended) { leave(phone.name); return; }
      const key = newKey();
      await wait(key);
      phone.wire.send({ t: "joined", name: phone.name, key });
      changed({ state: "joined", name: phone.name, pc: phone.pc });
    } catch (e) {
      if (phone.ended) return;
      refuse(e.message);
    }
  };

  const answer = async (sdp) => {
    // one phone: another try of it replaces the one before
    end(now, "");
    const pc = rtc(stun), phone = (now = { pc });
    changed({ state: "connecting" });
    pc.onconnectionstatechange = () => { if (pc.connectionState === "failed" || pc.connectionState === "closed") end(phone); };
    pc.ondatachannel = ({ channel }) => {
      if (phone.wire) { channel.close(); return; }
      channel.onclose = () => end(phone);
      phone.wire = wire(channel, { first: true, onMessage: (m) => { if (m?.t === "hello") void hello(phone, m); } });
    };
    await pc.setRemoteDescription({ type: "offer", sdp });
    await pc.setLocalDescription(await pc.createAnswer());
    await gatheringComplete(pc, 3000);
    return phone.ended ? null : pc.localDescription.sdp;
  };

  // wait listens for offers with key, and no longer for those with the key before.
  const wait = async (key) => {
    const next = await listen({ relay, topic: await topicOf(key), key }, answer, (e) => { end(now, ""); changed({ state: "refused", error: e.message }); });
    stop();
    stop = next;
    if (closed) stop();
  };

  const key = newKey();
  await wait(key);
  return {
    url: phoneLink(page, key, relay),
    close() {
      if (closed) return;
      closed = true;
      stop();
      end(now, "removed", true);
    },
  };
}

// ---- the phone ----

// browserOf is "Safari 27.3 on iPhone", for kubectl get nodes -o wide.
export function browserOf({ userAgent: ua, userAgentData } = navigator) {
  const device = /iPhone|iPad|Android/.exec(ua)?.[0] ?? userAgentData?.platform ?? "";
  const [, name, version] = /(Firefox|FxiOS|CriOS|EdgA?|Chrome)\/([\d]+)/.exec(ua) ?? [null, "Safari", /Version\/([\d.]+)/.exec(ua)?.[1] ?? ""];
  const browser = { FxiOS: "Firefox", CriOS: "Chrome", Edg: "Edge", EdgA: "Edge" }[name] ?? name;
  return [browser, version, device && `on ${device}`].filter(Boolean).join(" ");
}

// ownFiles makes the messages to the worker of a pod safe: the phone runs what the
// other computer says, but only with the files of its own page, and a pod gets no volume
// that a cluster of this browser keeps (volumes.js).
export function ownFiles(files) {
  return (value) => {
    const m = value?.m;
    if (m?.type === "start" || m?.type === "warm") Object.assign(m, files, { node: undefined, cpus: 1 });
    for (const v of Object.values(m?.config?.volumes ?? {})) delete v.pv;
    return value;
  };
}

// phoneNode makes this page the node that the link asked for. vm: the options of vmAPI,
// with absolute URLs. show({state, name, pods, error}) gets every change: "connecting",
// "joined", "lost" (it tries again), "away" (it stopped trying, a relay counts the messages),
// "failed" (it cannot join) and "left". Returns {leave, retry}.
export function phoneNode({ key, relay }, { stun, vm, show }) {
  const files = { kernelURL: vm.kernelURL, cpuURL: vm.cpuURL, initURL: vm.initURL };
  const pods = new Map(); // worker -> {name, images}
  let name = "", state = "", error = "", pc = null, link = null, workers = new Set(), left = false, tries = 0, timer = 0, lock = null;
  const tell = (to, why = "") => { state = to; error = why; show({ state, name, error, pods: [...pods.values()] }); };

  // iOS stops a page once the screen is off
  const awake = async () => {
    if (state !== "joined" || document.hidden || lock && !lock.released) return;
    lock = await navigator.wakeLock?.request("screen").catch(() => null);
  };

  const spawn = ({ p, d }) => {
    const w = takeWorker(vm.workerURL);
    const post = w.postMessage.bind(w), terminate = w.terminate.bind(w);
    w.postMessage = (m, transfer) => {
      if (m.type === "start") {
        pods.set(w, { name: String(m.hostname ?? ""), images: (m.containers ?? []).map((c) => String(c.image)) });
        tell(state);
      }
      post(m, transfer);
    };
    w.terminate = () => { terminate(); if (pods.delete(w)) tell(state); };
    relayWorker(w, p, d, workers);
  };

  const stop = () => {
    clearTimeout(timer);
    link?.close();
    link = null;
    if (pc) { pc.onconnectionstatechange = null; pc.close(); }
    pc = null;
    for (const w of workers) w.terminate();
    workers = new Set();
  };
  const again = (why, final = false) => {
    if (left || state === "failed") return;
    stop();
    if (!name && (final || ++tries > 3)) { tell("failed", why); return; }
    if (name && tries >= 5) { tell("away", why); return; }
    tell(name ? "lost" : "connecting", why);
    timer = setTimeout(connect, name ? 1000 * 2 ** tries++ : 1000);
  };

  async function connect() {
    clearTimeout(timer);
    // a hidden page of iOS stops in the middle of it: the next look at it tries again
    if (left || pc || document.hidden) return;
    const own = (pc = rtc(stun)), dc = own.createDataChannel("node");
    if (!name) tell("connecting");
    own.onconnectionstatechange = () => { if (own.connectionState === "failed") again("the connection failed"); };
    dc.onclose = () => { if (pc === own) again("the computer closed the connection"); };
    dc.onopen = () => {
      link = wire(dc, {
        filter: ownFiles(files),
        onMessage(m) {
          if (m.t === "spawn") spawn(m);
          else if (m.t === "joined") {
            ({ name, key } = m);
            tries = 0;
            // so that a reload joins again (index.js, lib.js)
            history.replaceState(null, "", phoneLink(location.href, key, relay));
            tell("joined");
            void awake();
          } else if (m.t === "refused") { stop(); tell("failed", m.error); }
          else if (m.t === "bye") { stop(); tell("failed", "Your computer removed this phone"); }
        },
      });
      link.send({ t: "hello", version: VERSION, kernel: vm.version, unsupported, cpus: navigator.hardwareConcurrency || 1, browser: browserOf() });
    };
    try {
      await own.setLocalDescription(await own.createOffer());
      await gatheringComplete(own, 3000);
      const sdp = await exchange({ name: "The computer", relay, topic: await topicOf(key), key }, own.localDescription.sdp, 15000);
      if (pc === own) await own.setRemoteDescription({ type: "answer", sdp });
    } catch (e) {
      if (pc === own) again(e.message, e.refused);
    }
  }

  const retry = () => { tries = 0; void connect(); };
  const visible = () => {
    if (document.hidden) return;
    void awake();
    if (state !== "failed") retry();
  };
  const leave = () => {
    if (left) return;
    left = true;
    document.removeEventListener("visibilitychange", visible);
    stop();
    void lock?.release();
    tell("left");
  };
  document.addEventListener("visibilitychange", visible);
  addEventListener("pagehide", () => { if (!left) stop(); });
  preload(vm);
  void connect();
  return { leave, retry };
}

// phonePage shows the node in element. It asks first: a link must not make a phone run the
// containers of somebody else. A page that iOS reloaded goes on by itself.
export function phonePage(element, link, { stun, vm }) {
  const SEEN = "tabernetes-phone";
  const el = (tag, text, css = "") => { const e = document.createElement(tag); e.textContent = text; e.style.cssText = css; return e; };
  const title = el("h2", "", "margin:0 0 .5em;font-size:1.3em"), text = el("p", "", "margin:0 0 1em"), list = el("ul", "", "margin:0 0 1em;padding-left:1.2em");
  const button = el("button", "", "font:inherit;padding:.7em 1.2em;border:0;border-radius:8px;background:#326ce5;color:#fff");
  button.type = "button";
  title.setAttribute("aria-live", "polite");
  const box = el("div", "", "box-sizing:border-box;height:100%;overflow:auto;padding:1.2em;background:#0d1117;color:#e6edf3;font:16px/1.5 system-ui,sans-serif");
  box.className = "tabernetes-phone";
  box.append(title, text, list, button);
  element.replaceChildren(box);
  const missing = !globalThis.crypto?.subtle ? "This page needs https." : unsupported && `${unsupported[0].toUpperCase()}${unsupported.slice(1)}. On an iPhone that is iOS 27.`;
  if (missing) {
    title.textContent = "This phone cannot join";
    text.textContent = missing;
    button.remove();
    return;
  }
  const show = ({ state, name, error, pods }) => {
    if (state === "joined") sessionStorage.setItem(SEEN, "1");
    if (state === "failed" || state === "left") sessionStorage.removeItem(SEEN);
    title.textContent = { connecting: "Connecting...", joined: `This phone is the node ${name}`, lost: "Connection lost, trying again...", away: "Your computer is gone", failed: "This phone is not in the cluster", left: "This phone left the cluster" }[state];
    text.textContent = {
      connecting: error ? `Trying again: ${error}.` : "The phone and your computer find each other.",
      joined: pods.length ? "Its pods run on this phone:" : "It has no pods yet. Keep this page open and the screen on.",
      lost: `${name} is out of the cluster until the page finds your computer again.`,
      away: `${name} was a node of its cluster. Is the page still open there?`,
      failed: `${error.replace(/\.$/, "")}. A code works for one phone, while the page on your computer is open. Make a new code there and scan it.`,
      left: "You can close this page.",
    }[state];
    list.replaceChildren(...pods.map((p) => el("li", `${p.name} (${p.images.join(", ")})`)));
    button.hidden = state === "failed" || state === "left";
    button.textContent = state === "away" ? "Try again" : "Leave the cluster";
    away = state === "away";
  };
  let node = null, away = false;
  const join = () => { node = phoneNode(link, { stun, vm, show }); };
  title.textContent = "Join a Kubernetes cluster";
  text.textContent = "The code you scanned makes this phone a node of the cluster in the browser of another computer. That cluster then runs its containers in this page, for as long as the page is open.";
  button.textContent = "Join with this phone";
  button.onclick = () => { if (!node) join(); else if (away) node.retry(); else node.leave(); };
  if (sessionStorage.getItem(SEEN)) join();
}
