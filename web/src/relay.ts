// relay: the signaling of a paired docker node (join --keep). The tab posts
// its WebRTC offer to the topic of the node on an ntfy server, sealed with
// the key of the node (AES-GCM), and waits for the answer on a reply topic of
// its own. Tab and node need only outgoing HTTPS, so the node needs no open
// port and survives a reload. node/agent/relay.go is the other side.

import { mirrorEndpoint } from "../../vm/api/images.ts";
import type { ICE, Pairing } from "./types.ts";

export const DEFAULT_RELAY = "https://ntfy.sh";
export const DEFAULT_STUN = "stun:stun.l.google.com:19302";

// stunFlag gives a docker node the STUN server of the page; the node has the same default. TURN is of the
// browser only: its address there is enough for both sides.
export const stunFlag = (stun: string) => (stun === DEFAULT_STUN ? "" : ` --stun=${/^[\w:.-]*$/.test(stun) ? stun : `'${stun.replaceAll("'", "'\\''")}'`}`);

export const b64url = (u8: Uint8Array) => btoa(String.fromCharCode(...u8)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64url = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const stream = (bytes: BlobPart, t: CompressionStream | DecompressionStream) => new Response(new Blob([bytes]).stream().pipeThrough(t)).arrayBuffer();

// gatheringComplete waits until the offer or answer of pc has its addresses, at most timeout ms. again: call it before an
// ICE restart. The state is still "complete" then, in Chromium even after setLocalDescription.
export function gatheringComplete(pc: RTCPeerConnection, timeout: number, again = false) {
  if (pc.iceGatheringState === "complete" && !again) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const t = setTimeout(resolve, timeout);
    pc.addEventListener("icegatheringstatechange", () => {
      if (pc.iceGatheringState === "complete") { clearTimeout(t); resolve(); }
    });
  });
}

// turnOption checks the option turn of the page: a list of servers, or the URL that connection asks for them. A
// mistake throws here and not at the first join.
export function turnOption(turn: RTCIceServer | RTCIceServer[] | string | URL | false | undefined) {
  if (!turn) return undefined;
  if (typeof turn === "string" || turn instanceof URL) {
    if (/^turns?:/i.test(turn as string)) throw new TypeError(`turn: a server needs a login: { urls: "${turn}", username, credential }`);
    return new URL(turn, location.href).href;
  }
  const list = [turn].flat() as RTCIceServer[];
  for (const { urls, username, credential } of list) {
    const all = [urls ?? []].flat() as string[];
    if (!all.length || !all.every((u) => /^(stun|turn)s?:/i.test(u))) throw new TypeError('turn: urls has to be like "turn:turn.example.com:3478"');
    if (all.some((u) => /^turn/i.test(u)) && !(username && credential)) throw new TypeError(`turn: ${all[0]} needs username and credential`);
  }
  return list;
}

// connection makes an RTCPeerConnection, and described gives it its offer or answer with all addresses. stun is the URL
// of a STUN server. turn (of turnOption) has more servers, or it is a URL that answers with them and a login
// (backend/turn): {iceServers}. Such a login is short, so each connection asks for one. Without an answer it goes on
// without them.
export function connection({ stun, turn }: ICE = {}) {
  const iceServers = [...(stun ? [{ urls: stun }] : []), ...(Array.isArray(turn) ? turn : [])];
  const pc = new RTCPeerConnection({ iceServers });
  if (typeof turn === "string") {
    const ask = () => addServers(pc, turn, iceServers);
    asked.set(pc, { ask, answered: ask() });
  }
  return pc;
}

const asked = new WeakMap<RTCPeerConnection, { ask(): Promise<void>; answered: Promise<void> }>();
async function addServers(pc: RTCPeerConnection, turn: string, own: RTCIceServer[]) {
  const { url, headers } = mirrorEndpoint(turn); // a login in the URL becomes a header
  try {
    const res = await fetch(url, { headers: headers as Record<string, string>, cache: "no-store", signal: AbortSignal.timeout(3000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const { iceServers } = await res.json();
    if (iceServers.length) pc.setConfiguration({ ...pc.getConfiguration(), iceServers: [...own, ...iceServers] });
  } catch (e) { console.warn(`tabernetes: no TURN server from ${url}:`, e); }
}

// iceRestart: the offer is for a connection that was lost (restart in join.ts). The login of the TURN server may be over then.
export async function described(pc: RTCPeerConnection, { iceRestart = false } = {}) {
  const turn = asked.get(pc);
  if (turn && iceRestart) turn.answered = turn.ask();
  await turn?.answered;
  // the browser asks the servers from here on
  const sdp = pc.signalingState === "have-remote-offer" ? await pc.createAnswer() : await pc.createOffer({ iceRestart });
  const gathered = gatheringComplete(pc, 3000, iceRestart);
  await pc.setLocalDescription(sdp);
  await gathered;
  return pc.localDescription!.sdp;
}

const keys = new Map<string, Promise<CryptoKey>>();
function importKey(key: string): Promise<CryptoKey> {
  if (!keys.has(key)) keys.set(key, crypto.subtle.importKey("raw", unb64url(key), "AES-GCM", false, ["encrypt", "decrypt"]));
  return keys.get(key)!;
}

// seal deflates and encrypts obj: base64url(nonce | ciphertext), like seal
// in relay.go.
export async function seal(key: string, obj: object) {
  const plain = await stream(new TextEncoder().encode(JSON.stringify(obj)), new CompressionStream("deflate-raw"));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await importKey(key), plain));
  const out = new Uint8Array(iv.length + ct.length);
  out.set(iv);
  out.set(ct, iv.length);
  return b64url(out);
}

export async function unseal(key: string, s: string) {
  const b = unb64url(s.trim());
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: b.subarray(0, 12) }, await importKey(key), b.subarray(12));
  return JSON.parse(new TextDecoder().decode(await stream(plain, new DecompressionStream("deflate-raw"))));
}

// publish sends body to a topic. ntfy says no with a reason: the public server allows an
// address 250 messages a day, and blocks some networks. That 403 has no CORS headers, so
// it is a plain "Failed to fetch"; the relay is there, both callers have a stream open.
async function publish(relay: string, topic: string, body: string) {
  const r = await fetch(`${relay}/${topic}`, { method: "POST", body }).catch(() => { throw new Error(`the relay ${relay} refused the message`); });
  if (r.ok) return;
  const why = await r.json().then((j) => j.error, () => r.statusText);
  throw Object.assign(new Error(`the relay ${relay} refused the message (${r.status}${why ? ` ${why}` : ""})`), { refused: true });
}

// exchange sends the offer sdp to the paired node p ({relay, topic, key})
// and returns its answer. It subscribes to the reply topic before it posts
// the offer, so the answer cannot come too early.
export async function exchange(p: Pairing, sdp: string, timeout = 20000): Promise<string> {
  const relay = p.relay.replace(/\/+$/, "");
  const reply = "tabernetes-" + b64url(crypto.getRandomValues(new Uint8Array(18)));
  const es = new EventSource(`${relay}/${reply}/sse`);
  let timer;
  try {
    const answer = new Promise<string>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`${p.name} did not answer through ${relay}`)), timeout);
      es.onmessage = async (e) => {
        try {
          const m = JSON.parse(e.data);
          if (m.event && m.event !== "message") return;
          const a = await unseal(p.key, m.message);
          if (typeof a.sdp === "string") resolve(a.sdp);
        } catch { /* not for us */ }
      };
    });
    answer.catch(() => {});
    const opened = new Promise<unknown>((resolve, reject) => {
      es.onopen = resolve;
      // EventSource retries on its own; an error before the first open is
      // a relay that cannot be reached (offline, blocked by the CSP).
      es.onerror = () => reject(new Error(`cannot reach the relay ${relay}`));
    });
    await Promise.race([opened, answer]); // answer: only its timeout
    await publish(relay, p.topic, await seal(p.key, { sdp, reply, t: Date.now() }));
    return await answer;
  } finally {
    clearTimeout(timer);
    es.close();
  }
}

// listen is the other end of exchange, for another browser (guest.ts): it calls answer(offer)
// for every offer that comes for p ({relay, topic, key}) and sends the SDP that it
// returns back; failed(error) tells when it could not. It resolves to a function that ends
// it, once it listens.
export async function listen(p: Omit<Pairing, "name">, answer: (sdp: string) => Promise<string | null>, failed: (e: Error) => void) {
  const relay = p.relay.replace(/\/+$/, "");
  const es = new EventSource(`${relay}/${p.topic}/sse`);
  es.onmessage = async (e) => {
    let offer;
    try {
      const m = JSON.parse(e.data);
      if (m.event && m.event !== "message") return;
      offer = await unseal(p.key, m.message);
      if (typeof offer.sdp !== "string" || !/^tabernetes-[\w-]+$/.test(offer.reply)) return;
    } catch { return; /* not for us */ }
    try {
      const sdp = await answer(offer.sdp);
      if (sdp) await publish(relay, offer.reply, await seal(p.key, { sdp }));
    } catch (err) {
      failed(err as Error);
    }
  };
  try {
    await new Promise<unknown>((resolve, reject) => {
      es.onopen = resolve;
      es.onerror = () => reject(new Error(`cannot reach the relay ${relay}`));
    });
  } catch (e) {
    es.close();
    throw e;
  }
  es.onerror = null; // it connects again by itself
  return () => es.close();
}

// sayGone tells the paired node p that its cluster is gone (poweroff,
// reboot, unjoin): the agent stops the node and its pods and waits for
// docker rm (node/agent/main.go). The tabs no longer dial it, and its
// pairing and CA are gone, so it would wait for the browser forever.
export async function sayGone(p: Pairing, timeout = 4000) {
  const relay = p.relay.replace(/\/+$/, "");
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeout);
  try {
    const r = await fetch(`${relay}/${p.topic}`, { method: "POST", body: await seal(p.key, { gone: true, t: Date.now() }), signal: ctl.signal });
    if (!r.ok) throw new Error(`relay ${relay}: ${r.status} ${r.statusText}`);
  } finally {
    clearTimeout(timer);
  }
}

// sayAllGone tells every paired node of the cluster that it is gone. The
// control plane must still run (pairedNodes); errors only go to the console.
export async function sayAllGone() {
  let list: Pairing[] = [];
  try { list = globalThis.tabernetes?.pairedNodes?.() ?? []; } catch { /* not booted */ }
  await Promise.all(list.map((p) => sayGone(p).catch((e) => console.warn(`tabernetes: telling ${p.name} that the cluster is gone:`, e))));
}
