// Another browser as a node of the cluster (join --remote): a phone, a tablet or another
// computer opens a link, or scans it as a QR code, and becomes the node browser-<n>, the
// guest. It is a node like a tab (bridge.ts): its kubelet runs in the Go of the control
// plane, and only the VMs of its pods run over there. The messages of a session go over a
// WebRTC data channel (wire.ts), and a tab of the cluster stands between: it is the tab
// side of the session.
//
//   shared worker <-- MessagePorts --> tab of the cluster <-- WebRTC --> guest
//
// With a real kubelet (join --remote --kubelet real) the guest runs a whole node instead, the VM of
// join --here (realnode.ts), and is for it what the container of join --docker is: each connection
// between the kubelet and the kube-apiserver has a data channel of its own. The packets
// between nodes and for pods in a browser go over the wire.
//
// The guest gets only the workers of its pods to run. What it sends reaches
// nothing but their ports: no shell, no API and no token of an admin.
//
// The link has a key in its fragment, which no server sees. The offer of the guest
// and the answer go through the relay (relay.ts), sealed with that key, on a topic
// made from it. The key is for one guest: once that joined, the tab forgets the key and
// gives the guest a new one, with which it comes back after a lost connection or a
// reload. iOS stops the page when the phone is locked, so this happens often.
//
// An outage ends nothing at first: for LOST ms both sides keep the pods and what they have to say to each other
// (wire.ts), and the guest makes a new connection to go on with. It has the old one until then, which may
// come back by itself. The node is NotReady meanwhile, as a machine without network (away). A side that ends on
// purpose closes the data channel while the connection works: then it is over at once.
import { relay as relayWorker } from "./bridge.ts";
import { browserOf } from "../../ctab/browser.ts";
import { DEFAULT_RELAY, b64url, connection, described, exchange, listen } from "./relay.ts";
import { ip4u } from "../../vm/host/addr.ts";
import { number } from "../../vm/host/flows.ts";
import { preload, takeWorker, unsupported } from "../../ctab/vm.ts";
import { refuseResume, resumes, wire, type Wire } from "./wire.ts";
import { unpackFile } from "./unpacker.ts";
import type { GuestConfig } from "./tabs.ts";
import type { PodWorker } from "../../ctab/types.ts";
import type { ICE, Pairing, VMFiles, VMOptions } from "./types.ts";

/** What the link of join --remote has. */
export type Invitation = Pick<Pairing, "key" | "relay">;

/** What a guest with a real kubelet needs for its VM. */
interface NodeStart {
  info: { name: string; ip: string };
  token: string;
  image: string;
  images?: VMOptions["images"];
  internet?: VMOptions["internet"];
}
export interface NodeMessage { start: NodeStart; uplink: MessagePort }
/** realGuest in join.ts */
interface Real {
  /** use(pc) goes on over another connection */
  (pc: RTCPeerConnection): Promise<{ name: string; ip: string; cluster: string; uplink: MessagePort; start: NodeStart; use(pc: RTCPeerConnection): void }>;
  api(channel: RTCDataChannel): void;
}

/** What happens to a guest. moved: it has another connection, and all else goes on. */
export interface GuestChange {
  state: "connecting" | "joined" | "moved" | "gone" | "removed" | "refused";
  name?: string;
  error?: string;
  pc?: RTCPeerConnection;
}
interface Guest {
  pc: RTCPeerConnection;
  channel: RTCDataChannel;
  wire: Wire;
  name?: string;
  ended?: boolean;
  greeted?: boolean;
  /** runs while the connection is lost: then the guest is gone */
  timer?: ReturnType<typeof setTimeout>;
  /** it does not answer */
  silent?: boolean;
  /** what the cluster knows of that */
  away?: boolean;
  /** of one with a real kubelet: goes on over another connection */
  use?(pc: RTCPeerConnection): void;
  /** of its node, a number */
  address?: number;
  /** the other nodes, of one with a real kubelet */
  nodes?: BroadcastChannel;
}

/** How far the real node of this browser is: a text for the page. */
export interface NodeState { text: string; ready?: boolean }
export type RealNode = (m: NodeMessage, o: { pc: RTCPeerConnection; link: Wire; tell(state: NodeState): void; ended(error: string): void }) => {
  packet(m: { to: number; packet: Uint8Array }): void;
  /** goes on over another connection */
  use(pc: RTCPeerConnection): void;
  close(): void;
};
interface GuestPod { name: string; images: string[] }
type GuestState = "" | "connecting" | "joined" | "lost" | "away" | "failed" | "left";
interface GuestView { state: GuestState; name: string; error: string; real: NodeState | null; pods: GuestPod[] }
interface GuestOptions extends ICE { vm: VMFiles; realNode: RealNode }

const VERSION = typeof TABERNETES_VERSION === "string" ? TABERNETES_VERSION : "dev";
const PARAM = "join";
const LOST = 5 * 60000; // ms that the pods outlive the connection. Kubernetes moves the pods of a node that is NotReady for as long
const works = (pc: RTCPeerConnection) => pc.connectionState === "connected";

const newKey = () => b64url(crypto.getRandomValues(new Uint8Array(16)));
const topicOf = async (key: string) => `tabernetes-${b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`browser ${key}`))).subarray(0, 18))}`;

// joinLink is the link to page that makes the browser that opens it a node.
export function joinLink(page: string, key: string, relay = DEFAULT_RELAY) {
  const url = new URL(page);
  url.hash = new URLSearchParams({ [PARAM]: key, ...(relay === DEFAULT_RELAY ? {} : { relay }) }).toString();
  return url.href;
}

// invitation returns what such a link has in its fragment, {key, relay}, or null.
export function invitation(hash: string): Invitation | null {
  const q = new URLSearchParams(hash.slice(1)), key = q.get(PARAM), relay = q.get("relay") ?? DEFAULT_RELAY;
  if (!key || !/^[\w-]{22}$/.test(key)) return null;
  try {
    const { protocol, hostname } = new URL(relay);
    if (protocol !== "https:" && hostname !== "localhost" && hostname !== "127.0.0.1") return null;
  } catch { return null; }
  return { key, relay };
}

// ---- the computer ----

// inviteGuest waits for another browser, the guest. open(port, cfg) opens a session (serveTab in bridge.ts) and
// resolves to the name of its node, leave(name) removes the node. vm: the options of
// vmAPI, only what can go to the shared worker. real: for a guest with a real kubelet, in place of open:
// real(pc) makes the node and resolves to {name, ip, cluster, start: what the guest needs for it, uplink}. away(name, true) says that the
// guest is out of reach, and away(name, false) that it is back. changed({state, name, pc}) tells what happens:
// "connecting", "joined", "moved", "gone" (it may come back), "removed" (close) or "refused" (with error). It resolves to {url, close} once the relay is there.
export async function inviteGuest({ page, relay, stun, turn, vm, open, real, leave, away = () => {}, changed = () => {} }: ICE & {
  page: string;
  relay: string;
  vm: Omit<VMFiles, "version" | "unsupported"> & Pick<VMOptions, "images" | "internet">;
  open(port: MessagePort, cfg: GuestConfig): Promise<string>;
  real?: Real;
  leave(name: string): void;
  away?(name: string, out: boolean): void;
  changed?(change: GuestChange): void;
}) {
  let closed = false, now: Guest | null = null; // the guest
  let stops: (() => void)[] = []; // of the keys that a guest may call with (wait)
  let coming: RTCPeerConnection | null = null; // the answer to its last offer, until its data channel is there
  const end = (guest: Guest | null, state: GuestChange["state"] | "" = "gone", bye = false, error: string | undefined = undefined) => {
    if (!guest || guest.ended) return;
    guest.ended = true;
    clearTimeout(guest.timer);
    guest.nodes?.close();
    if (bye) guest.wire.send({ t: "bye" });
    guest.wire.close();
    if (bye) setTimeout(() => guest.pc.close(), 500); // the message is on its way
    else guest.pc.close();
    if (guest.name) leave(guest.name);
    if (now === guest) now = null;
    if (state) changed({ state, name: guest.name, error });
  };

  // follow sees whether the guest is in reach, and tells the cluster. A lost connection may still come back, or the guest
  // makes another. One that works is not enough: the page behind it may hang.
  const follow = (guest: Guest) => {
    if (guest.ended) return;
    const out = !works(guest.pc) || !!guest.silent;
    if (out) guest.timer ??= setTimeout(() => end(guest), LOST);
    else {
      clearTimeout(guest.timer);
      guest.timer = undefined;
    }
    if (!guest.name || !!guest.away === out) return;
    guest.away = out;
    away(guest.name, out);
  };
  // use makes pc and its data channel those of the guest.
  const use = (guest: Guest, pc: RTCPeerConnection, channel: RTCDataChannel) => {
    guest.pc = pc;
    guest.channel = channel;
    pc.onconnectionstatechange = () => { if (guest.pc === pc) follow(guest); };
    channel.onclose = () => {
      if (guest.channel !== channel || guest.ended) return;
      if (works(pc)) { end(guest); return; } // it closed it
      guest.wire.lost();
      follow(guest);
    };
    pc.ondatachannel = ({ channel: more }) => {
      if (real && guest.name && more.label === "api") real.api(more);
      else more.close();
    };
  };
  // go on with the guest over another connection
  const move = (guest: Guest, pc: RTCPeerConnection, channel: RTCDataChannel) => {
    const old = guest.pc;
    use(guest, pc, channel);
    old.close();
    guest.use?.(pc);
    follow(guest);
    changed({ state: "moved", name: guest.name, pc });
  };

  // joined tells the guest its name and its new key. Until it has that, it calls with the one before.
  const joined = async (guest: Guest) => {
    const key = newKey(), forget = await wait(key);
    if (guest.ended) return;
    guest.wire.send({ t: "joined", name: guest.name, key });
    void guest.wire.settled().then(forget);
    changed({ state: "joined", name: guest.name, pc: guest.pc });
    follow(guest);
  };

  // hello: the guest says what it is, and gets its session.
  const hello = async (guest: Guest, m: any) => {
    if (guest.greeted) return;
    guest.greeted = true;
    const refuse = (error: string) => { guest.wire.send({ t: "refused", error }); changed({ state: "refused", error }); };
    if (m.version !== VERSION) {
      refuse(`the page of this browser is Tabernetes ${m.version}, the one of the cluster ${VERSION}: reload both`);
      return;
    }
    if (real) {
      if (m.handheld === true) { refuse("a real kubelet needs up to 4 GB of memory, more than a phone or tablet gives a page. Make a link with the virtual kubelet for it"); return; }
      try {
        const first = guest.pc, node = await real(first);
        guest.name = node.name;
        if (guest.ended) { leave(guest.name); return; }
        guest.use = node.use;
        if (guest.pc !== first) node.use(guest.pc);
        // The other nodes are in this browser, or behind another tab of it (nodeNetwork in nodenet.ts).
        guest.nodes = new BroadcastChannel(`tabernetes-nodes-${node.cluster}`);
        const me = guest.address = number(node.ip);
        guest.nodes.onmessage = ({ data }) => { if (data.to === me && !guest.wire.full) guest.wire.send({ t: "packet", to: data.to, packet: data.packet }); };
        await joined(guest);
        guest.wire.send({ t: "node", start: node.start, uplink: node.uplink });
      } catch (e) {
        if (!guest.ended) refuse((e as Error).message);
      }
      return;
    }
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = ({ data }) => {
      if (guest.ended) return;
      if (data.t === "spawn") guest.wire.send({ t: "spawn", p: data.p, d: data.d });
      else if (data.t === "hcall") port1.postMessage({ t: "hret", seq: data.seq, e: "not in a browser elsewhere" });
    };
    try {
      guest.name = await open(port2, {
        vm: { ...vm, version: String(m.kernel), unsupported: String(m.unsupported), several: false, noSpare: m.handheld === true },
        guest: { cpus: Math.min(Math.max(Math.trunc(m.cpus) || 1, 1), 64), memory: Math.min(Math.trunc(m.memory) || 4, 8), handheld: m.handheld === true, browser: String(m.browser).slice(0, 80) },
      });
      if (guest.ended) { leave(guest.name); return; }
      await joined(guest);
    } catch (e) {
      if (guest.ended) return;
      refuse((e as Error).message);
    }
  };

  const answer = async (sdp: string) => {
    if (closed) return null;
    // one guest: another try of it replaces the one before
    coming?.close();
    const pc = (coming = connection({ stun, turn }));
    if (!now) changed({ state: "connecting" });
    pc.onconnectionstatechange = () => { if (pc.connectionState === "failed") pc.close(); };
    pc.ondatachannel = ({ channel }) => {
      channel.binaryType = "arraybuffer";
      // The first message says whether the guest goes on or begins: a reload has lost its pods.
      channel.onmessage = (e) => {
        if (coming === pc) coming = null;
        if (closed) { pc.close(); return; }
        const has = resumes(e.data);
        if (has !== null) {
          if (now?.wire.accept(channel, has)) move(now, pc, channel);
          else refuseResume(channel); // and the next message is hello
          return;
        }
        if (now) { end(now, ""); changed({ state: "connecting" }); }
        const guest = {} as Guest;
        guest.wire = wire(channel, {
          first: true,
          onMessage(m) {
            if (m?.t === "hello") void hello(guest, m);
            else if (m?.t === "packet" && m.packet instanceof Uint8Array) {
              // with its own address only: the other nodes trust it
              if (m.packet.length >= 20 && ip4u(m.packet.subarray(12, 16)) === guest.address) guest.nodes?.postMessage({ to: m.to, packet: m.packet });
            }
            else if (m?.t === "ended") end(guest, "gone", false, String(m.error).slice(0, 1000)); // its real node
          },
          reached(there) { guest.silent = !there; follow(guest); },
          overflow() { end(guest); },
        });
        use(guest, pc, channel);
        now = guest;
        channel.onmessage!(e);
      };
    };
    try {
      await pc.setRemoteDescription({ type: "offer", sdp });
      const answer = await described(pc);
      return pc.signalingState === "closed" ? null : answer;
    } catch (e) {
      pc.close();
      if (coming !== pc) return null; // closed by the next one, or by close
      coming = null;
      throw e;
    }
  };

  // wait listens for offers with key. It resolves to a function that ends this for the keys before.
  const wait = async (key: string) => {
    const stop = await listen({ relay, topic: await topicOf(key), key }, answer, (e) => {
      if (!now) changed({ state: "refused", error: e.message }); // else the guest tries again
    });
    if (closed) stop();
    const before = stops;
    stops = [...before, stop];
    return () => {
      for (const s of before) s();
      stops = stops.filter((s) => !before.includes(s));
    };
  };

  const key = newKey();
  await wait(key);
  return {
    url: joinLink(page, key, relay),
    close() {
      if (closed) return;
      closed = true;
      for (const s of stops) s();
      coming?.close();
      end(now, "removed", true);
    },
  };
}

// ---- the guest ----

// A guest or a tablet has little memory for a page, and stops it in the background. Safari
// on an iPad says that it is a Mac.
const handheld = /iPhone|iPad|Android/.test(navigator.userAgent) || /Mac/.test(navigator.platform) && navigator.maxTouchPoints > 1;

// ownFiles makes the messages to the worker of a pod safe: the guest runs what the
// other browser says, but only with the files of its own page, and a pod gets no volume
// that a cluster of this browser keeps (volumes.ts).
export function ownFiles(files: object) {
  return (value: any) => {
    const m = value?.m;
    if (m?.type === "start" || m?.type === "warm") Object.assign(m, files, { node: undefined, cpus: 1 });
    for (const v of Object.values<{ pv?: unknown }>(m?.config?.volumes ?? {})) delete v.pv;
    return value;
  };
}

// guestNode makes this page the node that the link asked for. vm: the options of vmAPI,
// with absolute URLs. show({state, name, pods, error}) gets every change: "connecting",
// "joined", "lost" (it tries again, and the pods run on), "away" (it stopped trying, a relay counts the messages),
// "failed" (it cannot join) and "left". real: {text, ready} of a real node, without pods. realNode is the one
// of realnode.ts. Returns {leave, retry}.
export function guestNode({ key, relay }: Invitation, { stun, turn, vm, realNode, show }: GuestOptions & { show(view: GuestView): void }) {
  const files = { kernelURL: vm.kernelURL, cpuURL: vm.cpuURL, initURL: vm.initURL };
  const pods = new Map<object, GuestPod>(); // worker -> {name, images}
  let name = "", state: GuestState = "", error = "", link: Wire | null = null, workers = new Set<PodWorker>(), node: ReturnType<RealNode> | null = null, real: NodeState | null = null, left = false, tries = 0, timer: any = 0, lock: WakeLockSentinel | null = null;
  let pc: RTCPeerConnection | null = null; // the connection of link
  let over = false; // pc is only there until the next one works: link asks to go on over that
  let next: RTCPeerConnection | null = null; // the one that it makes
  let lost = false, waited = 0; // the connection of link does not work, for so many ms already
  let soon: any = 0;
  const tell = (to: GuestState, why = "") => { state = to; error = why; show({ state, name, error, real, pods: [...pods.values()] }); };

  // iOS stops a page once the screen is off
  const awake = async () => {
    if (state !== "joined" || document.hidden || lock && !lock.released) return;
    lock = await navigator.wakeLock?.request("screen").catch(() => null);
  };

  const spawn = ({ p, d }: { p: MessagePort; d?: MessagePort }) => {
    const w: PodWorker = takeWorker(vm.workerURL);
    const post = w.postMessage.bind(w), terminate = w.terminate.bind(w);
    w.postMessage = (m, transfer?) => {
      if (m.type === "start") {
        pods.set(w, { name: String(m.hostname ?? ""), images: (m.containers ?? []).map((c: { image: string }) => String(c.image)) });
        tell(state);
      }
      post(m, transfer);
    };
    w.terminate = () => { terminate(); if (pods.delete(w)) tell(state); };
    relayWorker(w, p, d, workers);
  };

  // drop ends the session with its pods, stop the connection that is on its way too
  const drop = () => {
    clearTimeout(soon);
    soon = 0;
    lost = over = false;
    node?.close();
    node = real = null;
    link?.close();
    link = null;
    const old = pc;
    pc = null;
    old?.close();
    for (const w of workers) w.terminate();
    workers = new Set();
  };
  const cancel = () => {
    clearTimeout(timer);
    const old = next;
    next = null;
    old?.close();
  };
  const stop = () => { cancel(); drop(); };
  const again = (why: string, final = false) => {
    if (left || state === "failed") return;
    cancel();
    if (lost && waited < LOST) {
      const wait = Math.min(1000 * 2 ** tries++, 5000);
      waited += wait;
      tell(name ? "lost" : "connecting", why);
      timer = setTimeout(connect, wait);
      return;
    }
    if (lost) tries = 5;
    drop();
    if (!name && (final || ++tries > 1)) { tell("failed", why); return; }
    if (name && tries >= 5) { tell("away", why); return; }
    tell(name ? "lost" : "connecting", why);
    timer = setTimeout(connect, name ? 1000 * 2 ** tries++ : 1000);
  };

  // follow sees whether the connection of link works. A lost one may still come back by itself: it stays
  // until a new one is there.
  const follow = () => {
    clearTimeout(soon);
    soon = 0;
    const gone = () => {
      if (lost || !link) return;
      lost = true;
      waited = tries = 0;
      again("the connection failed");
    };
    if (!pc || over) return;
    if (works(pc)) back();
    else if (pc.connectionState === "failed") gone();
    else soon = setTimeout(gone, 3000);
  };
  const back = () => {
    if (!lost) return;
    lost = false;
    tries = 0;
    cancel();
    tell(name ? "joined" : "connecting");
    void awake();
  };

  // use makes own and its data channel those of link
  const use = (own: RTCPeerConnection, dc: RTCDataChannel) => {
    const old = pc;
    pc = own;
    next = null;
    over = false;
    old?.close();
    own.onconnectionstatechange = () => { if (pc === own) follow(); };
    dc.onclose = () => {
      if (pc !== own || over) return;
      if (works(own)) { drop(); again("the cluster closed the connection"); return; }
      link?.lost();
      follow(); // Firefox closes it when the connection failed
    };
  };

  const begin = (own: RTCPeerConnection, dc: RTCDataChannel) => {
    use(own, dc);
    link = wire(dc, {
      filter: ownFiles(files),
      overflow() {
        lost = false;
        tries = 0;
        again("too much waited for the connection");
      },
      onMessage(m) {
        if (m.t === "spawn") spawn(m);
        else if (m.t === "packet") node?.packet(m);
        else if (m.t === "node" && !node) {
          const own = link!;
          real = { text: "It starts.", ready: false };
          node = realNode(m, {
            pc: pc!, link: link!,
            tell(now) { if (link === own) { real = { ready: false, ...now }; tell(state); } },
            ended(why) {
              if (link !== own) return;
              own.send({ t: "ended", error: why });
              tell("failed", why); // before the cluster closes the connection: it would try again
              setTimeout(stop, 200); // the message is on its way
            },
          });
          tell(state);
        }
        else if (m.t === "joined") {
          ({ name, key } = m);
          tries = 0;
          // so that a reload joins again (index.ts, lib.ts)
          history.replaceState(null, "", joinLink(location.href, key, relay));
          tell("joined");
          void awake();
        } else if (m.t === "refused") { stop(); tell("failed", m.error); }
        else if (m.t === "bye") { stop(); tell("failed", "The cluster removed this browser"); }
      },
    });
    link.send({ t: "hello", version: VERSION, kernel: vm.version, unsupported, cpus: navigator.hardwareConcurrency || 1, memory: navigator.deviceMemory, handheld, browser: browserOf() });
  };

  async function connect() {
    clearTimeout(timer);
    // a hidden page of iOS stops in the middle of it: the next look at it tries again
    if (left || next || pc && !lost || handheld && document.hidden) return;
    const own = (next = connection({ stun, turn })), dc = own.createDataChannel("node"), began = Date.now();
    if (!name) tell("connecting");
    const failed = (why: string, final = false) => {
      if (next !== own) return;
      waited += Math.min(Date.now() - began, 20000); // more is sleep
      again(why, final);
    };
    own.onconnectionstatechange = () => { if (own.connectionState === "failed") failed("the connection failed"); };
    dc.onclose = () => failed("the cluster closed the connection");
    dc.onopen = async () => {
      if (next !== own) return;
      if (link) {
        over = true; // but still open: a close says that this node leaves, until the cluster has the new one
        if (await link.resume(dc)) {
          if (next !== own) return;
          use(own, dc);
          node?.use(own);
          back();
          return;
        }
        if (next !== own) return;
        drop(); // the cluster gave this node up: it begins again
      }
      begin(own, dc);
    };
    let slow = 0;
    try {
      const offer = await described(own);
      if (!name) slow = setTimeout(() => { if (next === own) tell("connecting", "no answer yet, the link may be used already"); }, 4000);
      const sdp = await exchange({ name: "The cluster", relay, topic: await topicOf(key), key }, offer, 10000);
      if (next === own) await own.setRemoteDescription({ type: "answer", sdp });
    } catch (e) {
      failed((e as Error).message, (e as { refused?: boolean }).refused);
    } finally {
      clearTimeout(slow);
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
    removeEventListener("online", visible);
    stop();
    void lock?.release();
    tell("left");
  };
  document.addEventListener("visibilitychange", visible);
  addEventListener("online", visible); // the network is back
  addEventListener("pagehide", () => { if (!left) stop(); });
  preload(vm, unpackFile(vm.unzstdURL));
  void connect();
  return { leave, retry };
}

// guestPage shows the node in element. It asks first: a link must not make a browser run the
// containers of somebody else. A page that iOS reloaded goes on by itself.
export function guestPage(element: Element, link: Invitation, { stun, turn, vm, realNode }: GuestOptions) {
  const SEEN = "tabernetes-guest";
  const el = <T extends keyof HTMLElementTagNameMap>(tag: T, text: string, css = "") => { const e = document.createElement(tag); e.textContent = text; e.style.cssText = css; return e; };
  const title = el("h2", "", "margin:0 0 .5em;font-size:1.3em"), text = el("p", "", "margin:0 0 1em"), list = el("ul", "", "margin:0 0 1em;padding-left:1.2em");
  const button = el("button", "", "font:inherit;padding:.7em 1.2em;border:0;border-radius:8px;background:#326ce5;color:#fff");
  button.type = "button";
  title.setAttribute("aria-live", "polite");
  const box = el("div", "", "box-sizing:border-box;height:100%;overflow:auto;padding:1.2em;background:#0d1117;color:#e6edf3;font:16px/1.5 system-ui,sans-serif");
  box.className = "tabernetes-guest";
  box.append(title, text, list, button);
  element.replaceChildren(box);
  const missing = !globalThis.crypto?.subtle ? "This page needs https." : unsupported && `${unsupported[0].toUpperCase()}${unsupported.slice(1)}. Safari 27 on an iPhone is iOS 27.`;
  if (missing) {
    title.textContent = "This browser cannot join";
    text.textContent = missing;
    button.remove();
    return;
  }
  const show = ({ state, name, error, pods, real }: GuestView) => {
    if (state === "joined") sessionStorage.setItem(SEEN, "1");
    if (state === "failed" || state === "left") sessionStorage.removeItem(SEEN);
    title.textContent = { connecting: "Connecting...", joined: `This browser is the node ${name}`, lost: "Connection lost, trying again...", away: "The cluster is gone", failed: "This browser is not in the cluster", left: "This browser left the cluster" }[state as "left"];
    text.textContent = {
      connecting: error ? `Still trying: ${error}.` : "This browser and the cluster find each other.",
      joined: real ? `${real.ready ? "It is Ready. " : real.text ? `${real.text} ` : ""}The real kubelet, containerd and the pods run in a Linux VM in this page, with up to 4 GB of memory. Keep this page open.` : pods.length ? "Its pods run in this page:" : `It has no pods yet. Keep this page open${handheld ? " and the screen on" : ""}.`,
      lost: pods.length || real ? `${name} is NotReady until this page reaches the cluster again. ${real ? "It runs" : "Its pods run"} on for up to five minutes without it.` : `${name} is out of the cluster until this page reaches it again.`,
      away: `${name} was a node of its cluster. Is its page still open?`,
      failed: `${error.replace(/\.$/, "")}. ${name ? "To join again, make a new link on the page of the cluster." : "The link may be used already: it works for one browser, while the page of the cluster is open. Make a new one there."}`,
      left: "You can close this page.",
    }[state as "left"];
    list.replaceChildren(...pods.map((p) => el("li", `${p.name} (${p.images.join(", ")})`)));
    button.hidden = state === "failed" || state === "left";
    button.textContent = state === "away" ? "Try again" : "Leave the cluster";
    away = state === "away";
  };
  let node: ReturnType<typeof guestNode> | null = null, away = false;
  const join = () => { node = guestNode(link, { stun, turn, vm, realNode, show }); };
  title.textContent = "Join a Kubernetes cluster";
  text.textContent = "This link makes this browser a node of a cluster that runs in another browser. The cluster then runs containers in this page, for as long as the page is open.";
  button.textContent = "Join with this browser";
  button.onclick = () => { if (!node) join(); else if (away) node.retry(); else node.leave(); };
  if (sessionStorage.getItem(SEEN)) join();
}
