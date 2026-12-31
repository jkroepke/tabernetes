// "join" and "accept": connect a real kubelet to the in-browser control plane
// using WebRTC data channels. Signaling is copy & paste, no server involved.
// "join --keep" pairs the node instead: it stays in the cluster, and the tabs
// reach it again after a reload through a relay (relay.ts). "unjoin" ends
// the pairing. "join --here" starts the node in this tab, in a VM
// (vmnode.ts). "join --remote" shows a link and its QR code, which make another browser a node (guest.ts). The npm package has the same as calls (api, lib.ts).
import { mirrorsIn } from "../../ctab/connections.ts";
import { DEFAULT_RELAY, DEFAULT_STUN, connection, described, exchange, sayGone, stunFlag } from "./relay.ts";
import { serveTab } from "./bridge.ts";
import { inviteGuest } from "./guest.ts";
import { nodePeer } from "../../ctab/links.ts";
import { nodeDown, nodeUp } from "../../ctab/nodegateway.ts";
import { nodeConnected, nodeLost } from "./nodepods.ts";
import { pipe } from "./tabs.ts";
import { qrLines, qrSVG } from "./qr.ts";
import { progressLine } from "./progress.ts";
import { openTerm } from "./screen.ts";
import { MAX_CPUS, nodeVM } from "../../ntab/vmnode.ts";
import { unsupported } from "../../ctab/vm.ts";
import type { NodeVM } from "../../ntab/vmnode.ts";
import type { Terminal } from "@xterm/xterm";
import type { JoinedNode, JoiningNode, JoinOptions, LocalJoinOptions, LocalNode, NodeShell, Progress, RemoteChange, RemoteInvitation, RemoteJoinOptions, ShellOptions } from "./public.ts";
import type { Cluster, OpenNode } from "./tabs.ts";
import type { BuiltinContext, ICE, ImageConnections, Isolated, JoinInfo, MachineUse, OpenChannel, Pairing, TerminalBuiltins, VMOptions } from "./types.ts";

/** A node that this tab knows: of docker, in this tab, or another browser. */
interface NodeEntry {
  info: { name: string };
  /** its connection; a paired node may have none yet */
  pc: RTCPeerConnection | NodeVM | null;
  here?: true;
  /** ends another browser */
  guest?: () => void;
  /** a data channel that is open as long as the connection may come back */
  ctl?: RTCDataChannel;
  /** when the connection was lost */
  lost?: number;
}
/** One that waits for the accept line. */
interface Pending extends NodeEntry { pc: RTCPeerConnection }

/** A paired node that this tab dials. */
interface Paired { p: Pairing; delay: number; timer: any; eager: boolean; error?: string }

/** How far the image of a node is. */
interface Pulled { present: boolean; size: number; ms: number }
interface HereOptions { cpus?: number; verbose?: boolean; progress?: (p: Progress) => void; pulled?: (m: Pulled) => void }

interface DockerRun { image: string; info: JoinInfo; port: number; token: string; keep?: boolean; publish?: boolean; advertise?: string }

/** The options of join of the page, all kinds of nodes in one. */
type AnyJoinOptions = Omit<JoinOptions, "docker"> & { docker?: boolean } & Partial<Omit<LocalJoinOptions, "here">> & Partial<Omit<RemoteJoinOptions, "remote">> & { here?: boolean; remote?: boolean };

type Shown = Pick<BuiltinContext, "term" | "active">;

const LOST = 5 * 60000; // ms that a paired node keeps a lost connection (peerTimeout in node/agent/main.go)
// Who is at the other end: each connection has a certificate of its own there.
const fingerprint = (sdp = "") => /^a=fingerprint:(.+)$/m.exec(sdp)?.[1].trim();

const B = (s: string) => `\x1b[1m${s}\x1b[0m`;
const DIM = (s: string) => `\x1b[2m${s}\x1b[0m`;
const USAGE = "usage: join [[--docker] [--keep] | --remote [--kubelet virtual|real] | --here [--cpus <n>] [--verbose] | --kubectl] [--relay <ntfy URL>]";

// Instead of --privileged. See docs/Node Container.md (the wiki) for why each flag is needed.
const NODE_FLAGS = "--pull always --memory 2g --pids-limit 4096 --security-opt seccomp=unconfined --security-opt systempaths=unconfined --security-opt apparmor=unconfined --device /dev/net/tun";

async function deflate(str: string) {
  const s = new Blob([str]).stream().pipeThrough(new CompressionStream("deflate-raw"));
  return new Uint8Array(await new Response(s).arrayBuffer());
}
async function inflate(bytes: BlobPart) {
  const s = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  return await new Response(s).text();
}
const b64url = (u8: Uint8Array) => btoa(String.fromCharCode(...u8)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64url = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

export async function encodeToken(obj: object) { return b64url(await deflate(JSON.stringify(obj))); }
export async function decodeToken(s: string) { return JSON.parse(await inflate(unb64url(s.trim()))); }

const STATES: Record<string, [text: string, color: string]> = {
  new: ["waiting for accept", "#d29922"],
  connecting: ["connecting", "#d29922"],
  connected: ["connected", "#3fb950"],
  disconnected: ["disconnected", "#d29922"],
  failed: ["failed", "#f85149"],
  closed: ["closed", "#8b949e"],
};

// dockerRun is the command that starts a node, in one line. image: with its flags.
// publish: docker runs on another machine than the browser, the port is on all interfaces.
function dockerRun({ image, info, port, token, keep, publish, advertise }: DockerRun) {
  return [
    `docker run ${keep ? "-d --restart unless-stopped" : "--rm -it"}`,
    `-p ${publish ? "" : "127.0.0.1:"}${port}:${port}/udp --name tabernetes-${info.name}`,
    NODE_FLAGS, image, ...(advertise ? [`--advertise ${advertise}`] : []), token,
  ].join(" ");
}

// joinNodes connects docker nodes. It returns the commands join, unjoin and
// accept (builtins), the same for the page (api), and close. status is an element
// that shows every node and the state of its WebRTC connection.
// vm: the files of the VM of a node in this tab (join --here), with the kernel
// for nodes; images: the connections to the images (ctab/connections.ts), also to the node image.
// joinPage: the page that another browser opens (join --remote), this one by default.
export function joinNodes({ image, stun = DEFAULT_STUN, turn, relay = DEFAULT_RELAY, status, onNodes, cluster, vm, images, joinPage }: ICE & {
  image: string;
  relay?: string;
  status?: HTMLElement;
  onNodes?(nodes: readonly JoinedNode[]): void;
  cluster: Cluster | null;
  vm?: VMOptions & { isolated: Isolated };
  images?: ImageConnections;
  joinPage?: string | URL;
}) {
  const nodes: NodeEntry[] = [];
  // the shared worker has the way to the pods of a node
  const nodeThere = cluster ? nodeUp : nodeConnected, nodeGone = cluster ? nodeDown : nodeLost;
  const container = image + stunFlag(stun); // the end of a docker run, before other flags
  let pending: Pending | null = null;
  let seq = 0;
  // The paired nodes this tab dials (join --keep): name -> {p, delay, timer}.
  const paired = new Map<string, Paired>();

  // tell gives the page the nodes when one of them has changed (onNodes)
  let told = "";
  const tell = () => {
    const list = nodes.map(({ info, pc, here: inTab, guest: aGuest }) => ({
      name: info.name, here: !!inTab, remote: !!aGuest, keep: paired.has(info.name), state: !pc || pc.connectionState === "new" ? "waiting" : pc.connectionState,
      // why the last try through the relay failed, or why the node in this tab ended
      error: paired.get(info.name)?.error || (pc as NodeVM | null)?.error || "",
    }));
    const now = JSON.stringify(list);
    if (now === told) return;
    told = now;
    onNodes?.(list as JoinedNode[]);
  };

  const render = () => {
    tell();
    if (!status) return;
    if (!nodes.length) {
      // With a shared worker, every tab is a node already (tabs.ts).
      status.textContent = cluster ? "This tab is a node. Type join to connect a Docker node." : "No nodes. Type join to connect one.";
      return;
    }
    status.replaceChildren(...nodes.map(({ info, pc }) => {
      const [text, color] = !pc ? ["waiting for the node", "#d29922"]
        : STATES[pc.connectionState] || [pc.connectionState, "#8b949e"];
      const el = document.createElement("span");
      el.className = "tabernetes-node";
      const dot = document.createElement("span");
      dot.textContent = "\u25CF ";
      dot.style.color = color;
      el.append(dot, `${info.name} ${text}`);
      return el;
    }));
  };
  render();

  // incoming takes the data channels a node opens: they go on to the
  // control plane, but "bye" says the node stops (Ctrl-C, docker stop of a
  // node without --keep): it leaves the cluster with its pods at once, not
  // only when the last tab closes.
  const incoming = (pc: RTCPeerConnection, name: () => string) => (e: RTCDataChannelEvent) => {
    if (e.channel.label !== "bye") {
      cluster ? cluster.bridge(e.channel) : globalThis.tabernetes.attachChannel(e.channel);
      return;
    }
    e.channel.close();
    const n = name();
    if (!n) return;
    if (cluster) cluster.rpc("nodeLeft", n).catch(() => {});
    else globalThis.tabernetes.dropNode(n);
    pc.close();
    nodeGone(n);
    drop(n);
    render();
  };

  // channels returns open(label) for the data channels a tab opens to a node.
  const channels = (pc: RTCPeerConnection): OpenNode => (label) => new Promise((resolve, reject) => {
    const dc = pc.createDataChannel(label);
    const t = setTimeout(() => reject(new Error("data channel timeout")), 15000);
    dc.onopen = () => { clearTimeout(t); resolve(dc); };
    dc.onerror = (e) => { clearTimeout(t); reject((e as RTCErrorEvent).error || new Error("data channel error")); };
    dc.onclose = () => { clearTimeout(t); reject(new Error("data channel closed")); };
  });

  // portsOf returns what makes a data channel to the node for the pods that it is a gateway or mirror for (nodegateway.ts).
  const portsOf = (pc: RTCPeerConnection) => async (label: string) => {
    const { port1, port2 } = new MessageChannel();
    pipe(await channels(pc)(label), port1, label);
    return port2;
  };

  // watch follows the connection of a node. With the control plane in the
  // shared worker, every tab connects to every docker node; the worker learns
  // which tabs it can reach the node through.
  const watch = (pc: RTCPeerConnection, name: string, open: OpenNode) => {
    let up = false;
    pc.onconnectionstatechange = () => {
      const { connectionState } = pc, entry = nodes.find((n) => n.pc === pc);
      if (entry && connectionState === "connected") entry.lost = undefined;
      render();
      if (connectionState === "connected") {
        void nodeThere(name, portsOf(pc));
        if (cluster && !up) {
          cluster.dataChannels.set(name, open);
          void cluster.rpc("meshUp", name);
        }
        up = true;
      } else if (connectionState === "failed") {
        nodeGone(name);
        // The connection to a paired node may come back, and keep ends it if not. Any other is over: free it and
        // its data channels. The node goes too (meshDown in cluster.ts): its agent ends without a connection.
        if (!paired.has(name)) pc.close();
        if (cluster) {
          if (up) void cluster.rpc("meshDown", name);
          if (cluster.dataChannels.get(name)?.pc === pc) cluster.dataChannels.delete(name);
        } else if (up) globalThis.tabernetes.dropNode(name);
        up = false;
      }
    };
  };

  // meshConnect connects this tab to a docker node that joined through
  // another tab: the offer goes there through the shared worker.
  const meshConnect = async (name: string) => {
    if (nodes.some((n) => n.info.name === name && stays(n))) return;
    drop(name);
    const pc = connection({ stun, turn });
    const entry: NodeEntry = { pc, info: { name }, ctl: pc.createDataChannel("ctl") };
    nodes.push(entry);
    pc.ondatachannel = incoming(pc, () => name);
    const open = channels(pc);
    open.pc = pc;
    cluster!.dataChannels.set(name, open);
    watch(pc, name, open);
    render();
    // This tab may be older than the pairing.
    cluster!.rpc("pairedNodes").then((all) => all.filter((p) => p.name === name).forEach((p) => { if (!closed) keep(p); }), () => {});
    try {
      const sdp = await cluster!.rpc("meshOffer", name, await described(pc));
      await pc.setRemoteDescription({ type: "answer", sdp });
    } catch (e) {
      console.warn(`tabernetes: connecting to ${name}:`, e);
      pc.close();
      nodes.splice(nodes.indexOf(entry), 1);
      if (cluster!.dataChannels.get(name) === open) cluster!.dataChannels.delete(name);
      render();
    }
  };
  // The browsers elsewhere that this tab waits for or carries (guest.ts).
  const guests = new Set<{ close(): void }>();
  const dropGuests = () => { for (const p of guests) p.close(); };

  // poweroff and reboot: this cluster is gone, and the next boot makes new
  // builtins. These stop dialing and close their connections.
  let closed = false;
  const close = () => {
    closed = true;
    for (const s of paired.values()) clearTimeout(s.timer);
    paired.clear();
    dropGuests();
    for (const n of nodes) { n.pc?.close(); nodeGone(n.info.name); }
    nodes.length = 0;
    tell();
  };

  if (cluster) {
    cluster.on("closed", close);
    cluster.on("mesh", ({ name }) => meshConnect(name));
    cluster.rpc("meshNodes").then((names) => names.forEach(meshConnect), () => {});
    // The control plane is gone (poweroff, reboot, a crash): close the
    // connections, so that the docker nodes end like after the last tab.
    const down = () => {
      dropGuests();
      for (const { pc, info } of nodes) { pc!.close(); nodeGone(info.name); }
      pending = null;
      render();
    };
    cluster.on("exited", down);
    cluster.on("failed", down);
  }

  // A connection that may still come up, or is up.
  const alive = (pc: NodeEntry["pc"]) => pc && !["failed", "closed"].includes(pc.connectionState);
  // The same for a node. The connection to a paired one may come back after it failed (restart).
  const stays = ({ pc, info }: NodeEntry) => alive(pc) || pc?.connectionState === "failed" && paired.has(info.name);
  // drop removes the entries of a node whose connections ended.
  const drop = (name: string) => {
    for (let i = nodes.length - 1; i >= 0; i--) if (nodes[i].info.name === name && !stays(nodes[i]) && nodes[i] !== pending) nodes.splice(i, 1);
  };

  // connected resolves once pc is, and rejects if it fails. failed: it did so before, and gets another try.
  const connected = (pc: RTCPeerConnection, name: string, timeout = 30000, failed = false) => new Promise<void>((resolve, reject) => {
    const done = (e?: Error) => {
      clearTimeout(timer);
      pc.removeEventListener("connectionstatechange", check);
      if (e) reject(e); else resolve();
    };
    const check = () => {
      if (pc.connectionState === "connected") done();
      else if (["failed", "closed"].includes(pc.connectionState) && !failed) done(new Error(`the connection to ${name} failed`));
      failed = false;
    };
    const timer = setTimeout(() => done(new Error(`the connection to ${name} does not come up`)), timeout);
    pc.addEventListener("connectionstatechange", check);
    check();
  });

  // restart brings the lost connection of the paired node p back over the addresses that both sides have now. Its data
  // channels go on, and with them the TCP connections to the pods. It resolves to false if that is over: the
  // node has started again or takes every offer for a new connection (an older one), the channels are closed (Firefox does
  // that when the connection fails), or it took too long.
  const restart = async (p: Pairing, entry: NodeEntry) => {
    const pc = entry.pc as RTCPeerConnection, node = fingerprint(pc.remoteDescription?.sdp);
    entry.lost ??= Date.now();
    if (!node || entry.ctl?.readyState !== "open" || Date.now() - entry.lost > LOST) return false;
    try {
      const sdp = await exchange(p, await described(pc, { iceRestart: true }));
      if (fingerprint(sdp) !== node) return false;
      await pc.setRemoteDescription({ type: "answer", sdp });
      await connected(pc, p.name, 10000, true);
    } catch (e) {
      // it may have come back by itself meanwhile, over the old addresses
      if (pc.signalingState === "have-local-offer") await pc.setLocalDescription({ type: "rollback" }).catch(() => {});
      if (pc.connectionState !== "connected") throw e;
    }
    return true;
  };

  // dial connects this tab to the paired node p through the relay. It
  // resolves true once the node is connected, or when it was already.
  const dial = async (p: Pairing) => {
    const cur = nodes.find((n) => n.info.name === p.name && stays(n));
    if (cur) {
      // A lost peer may come back by itself, but not over other addresses, and a restarted node never does.
      if (!["disconnected", "failed"].includes(cur.pc!.connectionState) || await restart(p, cur)) return true;
      cur.pc!.close();
      nodeGone(p.name);
    }
    drop(p.name);
    const pc = connection({ stun, turn });
    const entry: NodeEntry = { pc, info: { name: p.name }, ctl: pc.createDataChannel("ctl") };
    nodes.push(entry);
    pc.ondatachannel = incoming(pc, () => p.name);
    const open = channels(pc);
    open.pc = pc;
    watch(pc, p.name, open);
    render();
    try {
      const sdp = await exchange(p, await described(pc));
      await pc.setRemoteDescription({ type: "answer", sdp });
      if (cluster) cluster.dataChannels.set(p.name, open);
      else {
        const err = globalThis.tabernetes.restoreNode(p.name, open);
        if (err) throw err;
      }
      await connected(pc, p.name);
      return true;
    } catch (e) {
      pc.close();
      render();
      throw e;
    }
  };

  // keep dials the paired node p until this tab is connected to it, and
  // again whenever the connection ends. A node that does not answer is
  // asked less often, at most once a minute.
  // eager: join --keep waits for the node to start, try often.
  const keep = (p: Pairing, eager = false) => {
    if (paired.has(p.name)) return;
    const s: Paired = { p, delay: 5000, timer: 0, eager };
    paired.set(p.name, s);
    if (!nodes.some((n) => n.info.name === p.name)) nodes.push({ pc: null, info: { name: p.name } });
    render();
    const attempt = async () => {
      if (paired.get(p.name) !== s || cluster?.ended) return;
      let ok = false;
      try {
        ok = await dial(p);
        s.error = "";
      } catch (e) {
        s.error = (e as Error).message;
        console.debug(`tabernetes: ${p.name}:`, (e as Error).message);
      }
      if (paired.get(p.name) !== s) return;
      tell();
      if (ok) s.eager = false;
      // a lost connection waits for its node only so long (LOST)
      s.delay = ok || nodes.some((n) => n.info.name === p.name && n.lost && stays(n)) ? 5000 : Math.min(s.delay * 2, 60000);
      s.timer = setTimeout(attempt, ok ? 5000 : s.eager ? 2000 : s.delay);
    };
    void attempt();
  };
  const unkeep = (name: string) => {
    const s = paired.get(name);
    if (!s) return;
    clearTimeout(s.timer);
    paired.delete(name);
    for (const n of nodes) if (n.info.name === name) n.pc?.close();
    nodeGone(name);
    for (let i = nodes.length - 1; i >= 0; i--) if (nodes[i].info.name === name) nodes.splice(i, 1);
    render();
  };
  // The paired nodes of the cluster: this tab dials them from the start.
  (async () => {
    let list: Pairing[];
    if (cluster) list = await cluster.rpc("pairedNodes");
    else {
      while (!closed && !globalThis.tabernetes?.ready) await new Promise((r) => setTimeout(r, 500));
      if (closed) return;
      await globalThis.tabernetes.ready;
      if (closed) return;
      list = globalThis.tabernetes.pairedNodes();
    }
    list.forEach(keep as (p: Pairing) => void);
  })().catch((e) => console.debug("tabernetes: paired nodes:", e));

  // offer prepares a node that joins by copy and paste: the token carries
  // the offer of the connection pc.
  const offer = async () => {
    const pc = connection({ stun, turn });
    pc.createDataChannel("ctl");
    // With the control plane in the shared worker, the data channels go on there.
    let joining = "";
    pc.ondatachannel = incoming(pc, () => joining);
    const open = channels(pc);
    open.pc = pc;
    let info: JoinInfo;
    if (cluster) {
      info = await cluster.rpc("prepareJoin");
      cluster.dataChannels.set(info.name, open);
    } else info = await globalThis.tabernetes.prepareJoin(open);
    joining = info.name;
    await described(pc);
    // One port per node: the names are unique in the cluster, a counter of
    // this tab is not, and two containers cannot publish the same port.
    const port = 50000 + ((Number(info.name.replace(/^\D+/, "")) || ++seq) % 10000);
    const token = await encodeToken({
      v: 1, n: info.name, ip: info.ip, t: info.token, ca: info.ca, sdp: pc.localDescription!.sdp, p: port,
    });
    return { pc, open, info, port, token };
  };

  // answerSDP is the SDP in the "accept ..." line of a node, or null.
  const answerSDP = async (answer: string) => {
    try {
      const { sdp } = await decodeToken(answer.trim().replace(/^accept\s+/, ""));
      return typeof sdp === "string" ? sdp : null;
    } catch { return null; }
  };

  // finish hands the answer of the node to the pending connection.
  const finish = async (answer: string, term: Terminal) => {
    const sdp = await answerSDP(answer);
    if (!sdp) {
      term.writeln(`That is not the ${B("accept ...")} line of the node.`);
      return false;
    }
    await pending!.pc.setRemoteDescription({ type: "answer", sdp });
    term.writeln(`Connecting ${pending!.info.name}... the status line below the terminal shows the connection.`);
    pending = null;
    render();
    return true;
  };

  // relayURL returns the URL of a relay, or null for one that cannot be it.
  const relayURL = (via: string) => {
    let url;
    try { url = new URL(via); } catch { return null; }
    if (url.protocol !== "https:" && !/^(localhost|127\.0\.0\.1|\[::1\])$/.test(url.hostname)) return null;
    return url.href.replace(/\/+$/, "");
  };
  const BAD_RELAY = "The relay must be an https:// URL of an ntfy server.";

  // pair prepares a node of join --keep (or a kubectl): the token has no
  // offer but the relay, the topic and the key of the node. The container
  // starts the node at once and waits for offers; this tab sends one until
  // the node answers (keep).
  const pair = async (href: string, kubectl = false) => {
    const noOpen = () => Promise.reject(new Error("no tab is connected to the node"));
    let info: JoinInfo;
    if (kubectl) info = cluster ? await cluster.rpc("prepareKubectl", href) : await globalThis.tabernetes.prepareKubectl(href);
    else if (cluster) info = await cluster.rpc("prepareJoin", href);
    else info = await globalThis.tabernetes.prepareJoin(noOpen, href);
    const p = info.pairing;
    // kubectl-<n> gets the ports above the nodes: 59000 + n
    const port = kubectl ? 59000 + (Number(info.name.replace(/^\D+/, "")) % 1000)
      : 50000 + ((Number(info.name.replace(/^\D+/, "")) || ++seq) % 10000);
    const token = await encodeToken({
      v: 1, n: info.name, ip: info.ip, t: info.token, ca: info.ca, p: port, ru: p.relay, rt: p.topic, k: p.key,
      ...(kubectl ? { kind: "kubectl" } : {}),
    });
    globalThis.tabernetesLastJoin = { token, port, name: info.name, paired: true };
    return { info, p, port, token };
  };

  // joinPaired is join --keep and join --kubectl.
  const joinPaired = async (via: string, { term, active }: Shown, kubectl = false) => {
    const href = relayURL(via);
    if (!href) {
      term.writeln(BAD_RELAY);
      return;
    }
    const { info, p, port, token } = await pair(href, kubectl);
    if (kubectl) return showKubectl(info, p, port, token, { term, active });
    const run = (ports: string) => `docker run -d --restart unless-stopped ${ports} --name tabernetes-${info.name}`;
    term.writeln(`Start the node on a machine with docker. It stays in the cluster: when this page`);
    term.writeln(`reloads, the tabs find it again through ${p.relay} (end to end encrypted).`);
    term.writeln("");
    term.writeln(B(`${run(`-p ${port}:${port}/udp`)} \\`));
    term.writeln(B(`  ${NODE_FLAGS} \\`));
    term.writeln(B(`  ${container} \\`));
    term.writeln(B(`  ${token}`));
    term.writeln("");
    term.writeln(`On the machine of this browser, publish the port on ${B(`127.0.0.1:${port}:${port}/udp`)} only.`);
    term.writeln(`In your network, add ${B("--advertise <LAN IP of that machine>")} before the token.`);
    term.writeln(`${B(`unjoin ${info.name}`)} removes the node again.`);
    term.writeln("");
    if (navigator.clipboard?.writeText) {
      const cmd = dockerRun({ image: container, info, port, token, keep: true, publish: true });
      await navigator.clipboard.writeText(cmd).then(() => term.writeln(DIM("(the docker command was copied to your clipboard)")), () => {});
    }
    keep(p, true);
    term.writeln(`Waiting for ${info.name}... Ctrl-C stops waiting, the tab keeps trying.`);
    while (active()) {
      if (nodes.some((n) => n.info.name === info.name && n.pc?.connectionState === "connected")) {
        term.writeln(`${info.name} is connected. ${B("kubectl get nodes")} shows it once its kubelet has registered.`);
        return;
      }
      await new Promise((r) => setTimeout(r, 500));
    }
  };

  // nodeInTab prepares a node in a VM, of this tab or of another browser. open(label) connects to its
  // kubelet. uplink: its pods reach those of the tabs over it, and the other way round.
  const nodeInTab = async (open: OpenChannel) => {
    const info = cluster ? await cluster.rpc("prepareJoin") : await globalThis.tabernetes.prepareJoin(open);
    const token = await encodeToken({
      v: 1, kind: "vm", n: info.name, ip: info.ip, t: info.token, ca: info.ca,
      m: Object.keys(mirrorsIn(images)), // for the containerd of the node
      f: info.flannel,
    });
    const { port1: uplink, port2 } = new MessageChannel();
    if (cluster) cluster.nodeNetwork(info.name, port2);
    else globalThis.tabernetes.nodeNetwork(info.name, nodePeer(port2));
    return { info, token, uplink };
  };

  // here starts a node in this tab. log(text) gets the output of its agent.
  const here = async (log: (text: string) => void, { cpus, verbose, progress, pulled }: HereOptions = {}) => {
    if (unsupported) throw new Error(unsupported);
    if (cpus !== undefined && !(Number.isInteger(cpus) && cpus >= 1 && cpus <= MAX_CPUS)) throw new TypeError(`a node in the tab has 1 to ${MAX_CPUS} CPUs`);
    if (!vm?.kernelURL) throw new Error("this page has no kernel for a node in the browser");
    let node: NodeVM | null = null;
    const open = (label: string) => (node ? node.open(label) : Promise.reject(new Error("the node starts")));
    const { info, token, uplink } = await nodeInTab(open);
    node = nodeVM({
      vm, image, info, token, cpus, verbose, volumes: true, uplink, log, progress, pulled,
      unsaved(volume, message) {
        if (cluster) cluster.rpc("volumeUnsaved", info.name, volume, message).catch(() => {}); // or the cluster is gone
        else globalThis.tabernetes.volumeUnsaved(info.name, volume, message);
      },
      onChannel: (ch: RTCDataChannel) => (cluster ? cluster.bridge(ch) : globalThis.tabernetes.attachChannel(ch)),
    });
    if (cluster) cluster.dataChannels.set(info.name, open);
    node.onconnectionstatechange = () => {
      if (["failed", "closed"].includes(node!.connectionState)) {
        if (cluster) {
          cluster.dataChannels.delete(info.name);
          cluster.rpc("nodeLeft", info.name).catch(() => {}); // or the cluster is gone
        } else globalThis.tabernetes.dropNode(info.name);
      }
      render();
    };
    nodes.push({ pc: node, info, here: true });
    render();
    return { info, node };
  };

  const pulledText = (m: Pulled) => (m.present ? "The node image is in the browser already." : `Pulled the node image (${Math.round(m.size / 1e6)} MB) in ${Math.round(m.ms / 1000)} s.`);

  // joinHere is join --here: it shows the log of the agent until the
  // node runs, or Ctrl-C.
  const joinHere = async ({ cpus, verbose }: Pick<HereOptions, "cpus" | "verbose">, { term, active }: Shown) => {
    let quiet = false, bar = false; // bar: the last row is the one of the download
    const show = (text: string) => { if (!quiet) term.write(text.replace(/\r?\n/g, "\r\n")); };
    const { info, node } = await here(show, {
      cpus,
      verbose,
      progress({ loaded, total }) {
        if (quiet) return;
        bar = true;
        term.write(progressLine(term.cols, ["downloading the node image", "downloading"], loaded, total));
      },
      pulled(m) {
        if (!quiet) term.writeln(`\r\x1b[K${pulledText(m)}`);
        bar = false;
      },
    });
    term.writeln(`${info.name} starts in this tab: a Linux VM with containerd and the real kubelet.`);
    term.writeln(DIM(`It needs up to 4 GB of memory and ends with this tab, or with ${`unjoin ${info.name}`}.`));
    const t0 = Date.now();
    while (active()) {
      if (!alive(node)) {
        quiet = true;
        if (bar) term.writeln("");
        term.writeln(`${info.name} ended: ${node.error || "it was removed"}`);
        return 1;
      }
      if (node.ready) {
        term.writeln(`${info.name} is Ready after ${Math.round((Date.now() - t0) / 1000)} s. ${B("kubectl get nodes")} shows it.`);
        break;
      }
      // the timer is for Ctrl-C
      await Promise.race([node.whenReady.catch(() => {}), new Promise((r) => setTimeout(r, 50))]);
    }
    quiet = true;
    if (bar) term.writeln("");
  };

  // realGuest makes the node of a browser elsewhere with a real kubelet, whose VM runs there (realnode.ts).
  const realGuest = async (pc: RTCPeerConnection) => {
    let to = channels(pc);
    const open: OpenNode = (label) => to(label), use = (now: RTCPeerConnection) => { to = channels(now); };
    const { info, token, uplink } = await nodeInTab(open);
    if (cluster) cluster.dataChannels.set(info.name, open);
    return { name: info.name, ip: info.ip, cluster: info.caHash, uplink, use, start: { info: { name: info.name, ip: info.ip }, token, image, images, internet: vm!.internet } };
  };
  realGuest.api = (dc: RTCDataChannel) => (cluster ? cluster.bridge(dc) : globalThis.tabernetes.attachChannel(dc));

  // guest prepares the link for one browser elsewhere, with its QR code. on gets every change
  // ({state, name, error}, inviteGuest in guest.ts).
  const guest = async ({ page = joinPage, relay: via = relay, kubelet = "virtual", on = () => {} }: { page?: string | URL; relay?: string; kubelet?: string; on?: (change: RemoteChange) => void } = {}) => {
    if (!["virtual", "real"].includes(kubelet)) throw new TypeError("join: kubelet is virtual or real");
    if (!vm) throw new Error("this page runs no pods, so another browser cannot run them for it either");
    const href = relayURL(via);
    if (!href) throw new TypeError(`join: ${BAD_RELAY}`);
    const here = new URL(location.href);
    here.search = here.hash = "";
    let entry: NodeEntry | null = null; // in the status line
    const gone = () => {
      if (entry) nodes.splice(nodes.indexOf(entry), 1);
      entry = null;
      render();
    };
    const abs = (u: string) => new URL(u, location.href).href;
    const invited = await inviteGuest({
      page: new URL(page ?? here, location.href).href, relay: href, stun, turn,
      vm: { images, internet: vm.internet, workerURL: abs(vm.workerURL), kernelURL: abs(vm.kernelURL), cpuURL: abs(vm.cpuURL), severalURL: abs(vm.severalURL ?? vm.kernelURL), initURL: abs(vm.initURL) },
      open: async (port, cfg) => (cluster ? cluster.openGuest(port, cfg) : (await serveTab(port, cfg)).name),
      real: kubelet === "real" ? realGuest : undefined,
      leave(name) {
        cluster?.dataChannels.delete(name);
        if (cluster) cluster.rpc("nodeLeft", name).catch(() => {}); // or the cluster is gone
        else globalThis.tabernetes.dropNode(name);
      },
      away(name, out) {
        if (cluster) cluster.rpc("nodeAway", name, out).catch(() => {});
        else globalThis.tabernetes.nodeAway(name, out);
      },
      changed(c) {
        if (c.state === "moved") {
          if (entry) entry.pc = c.pc!;
          c.pc!.addEventListener("connectionstatechange", render);
          render();
          return;
        }
        if (c.state === "joined") {
          gone();
          nodes.push(entry = { pc: c.pc!, info: { name: c.name! }, guest: () => p.close() });
          c.pc!.addEventListener("connectionstatechange", render);
          render();
        } else if (c.state === "gone" || c.state === "removed") gone();
        on({ state: c.state, name: c.name, error: c.error });
      },
    });
    const p = { url: invited.url, closed: false, close() { p.closed = true; guests.delete(p); invited.close(); } };
    guests.add(p);
    return p;
  };

  // joinGuest is join --remote.
  const joinGuest = async (via: string, kubelet: string, { term, active }: Shown) => {
    let last = null as RemoteChange | null, told = false;
    const p = await guest({ relay: via, kubelet, on: (c) => { last = c; } });
    for (const l of qrLines(p.url)) term.writeln(l);
    term.writeln("");
    term.writeln(`Scan it with a phone, or open the link in any browser: ${p.url}`);
    term.writeln(DIM(`That browser runs ${kubelet === "real" ? "a real node" : "pods"} of this cluster, as long as its page and this tab are open. The link is for one browser.`));
    if (kubelet === "real") term.writeln(DIM("It is for a computer: the node needs up to 4 GB of memory there."));
    if (/^(localhost|127\.|\[::1\])/.test(new URL(p.url).hostname)) term.writeln(`Only a browser on this computer can open ${new URL(p.url).hostname}. Another device needs a page with https in your network or on the internet.`);
    term.writeln("Waiting for the browser... Ctrl-C drops the link.");
    while (active()) {
      if (last?.state === "joined") {
        term.writeln(`${last.name} joined. ${B("kubectl get nodes")} shows it${kubelet === "real" ? " once its kubelet runs" : ""}, and ${B(`unjoin ${last.name}`)} removes it.`);
        return 0;
      }
      if (last?.state === "connecting" && !told) { told = true; term.writeln("A browser opened the link, connecting..."); }
      if (last?.state === "refused") { term.writeln(`join: ${last.error}`); p.close(); return 1; }
      if (p.closed) return 1;
      await new Promise<void>((r) => { setTimeout(r, 100); });
    }
    if (last?.state !== "joined") p.close();
    return 130;
  };

  const help = (term: Terminal) => {
    for (const l of [
      USAGE,
      "",
      `${B("join --docker")}   connect a docker node for this visit, as join alone does. Copy and paste: the`,
      `                docker run carries the offer, and join asks for the ${B("accept ...")} line`,
      `                the node prints. The node ends with the last tab of this page.`,
      `${B("join --keep")}     a node that stays: it reconnects after a reload and after its`,
      `                container restarts, and nothing is pasted back. The tabs find it`,
      `                through a relay (ntfy), end to end encrypted. A server needs no`,
      `                open port. ${B("unjoin <node>")} removes it.`,
      `${B("join --here")}     a node in this tab, without docker: the real kubelet, containerd,`,
      `                kube-proxy and flannel in a Linux VM. Slow, and it needs up to 4 GB of`,
      `                memory. ${B("unjoin <node>")} ends it. It has up to four CPU cores, with`,
      `                ${B("--cpus <n>")} up to n (at most ${MAX_CPUS}), if your browser and computer do.`,
      `                ${B("--verbose")} shows all that the kubelet and containerd log.`,
      `${B("join --remote")}   another browser as a node, on a phone or a computer: scan the QR code or`,
      `                open the link. It needs Chrome 137, Firefox 153 or Safari 27 (iOS 27).`,
      `                ${B("unjoin browser-<n>")} removes it. With ${B("--kubelet real")} that browser runs`,
      `                a whole node like ${B("--here")}, for a computer: it needs up to 4 GB of memory.`,
      `${B("join --kubectl")}  run kubectl outside the browser: the same node image forwards`,
      `                127.0.0.1:6443 to the cluster and prints a kubeconfig.`,
      `                ${B("unjoin kubectl-<n>")} takes the access back.`,
      `${B("--relay <URL>")}   the ntfy server for --keep, --remote and --kubectl (default ${relay}).`,
      "",
      `Docker on another machine: publish the UDP port on all interfaces (${B("-p <port>:<port>/udp")}).`,
      `A server with a public IP needs nothing else. In your network, add`,
      `${B("--advertise <LAN IP>")} before the token.`,
    ]) term.writeln(l);
  };

  // showKubectl prints the docker run of join --kubectl and waits for it.
  const showKubectl = async (info: JoinInfo, p: Pairing, port: number, token: string, { term, active }: Shown) => {
    const cmd = `docker run -d --restart unless-stopped -p 127.0.0.1:6443:6443 -p 127.0.0.1:${port}:${port}/udp --name tabernetes-${info.name} ${container} kubectl ${token}`;
    term.writeln(`Run kubectl on this machine against the cluster in this browser. With docker:`);
    term.writeln("");
    term.writeln(B(`docker run -d --restart unless-stopped -p 127.0.0.1:6443:6443 \\`));
    term.writeln(B(`  -p 127.0.0.1:${port}:${port}/udp --name tabernetes-${info.name} \\`));
    term.writeln(B(`  ${container} kubectl \\`));
    term.writeln(B(`  ${token}`));
    term.writeln(B(`docker logs tabernetes-${info.name} 2>/dev/null > tabernetes.kubeconfig`));
    term.writeln(B(`KUBECONFIG=tabernetes.kubeconfig kubectl get nodes`));
    term.writeln("");
    term.writeln(`The container prints the kubeconfig: https://127.0.0.1:6443, the CA and a token`);
    term.writeln(`of the ServiceAccount kube-system/tabernetes-${info.name} (${B("cluster-admin")}, valid for a year).`);
    term.writeln(`Keep it like a password. It reconnects through ${p.relay} after a reload.`);
    term.writeln(`${B(`unjoin ${info.name}`)} takes the access back.`);
    term.writeln("");
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(cmd).then(() => term.writeln(DIM("(the docker command was copied to your clipboard)")), () => {});
    }
    keep(p, true);
    term.writeln(`Waiting for ${info.name}... Ctrl-C stops waiting, the tab keeps trying.`);
    while (active()) {
      if (nodes.some((n) => n.info.name === info.name && n.pc?.connectionState === "connected")) {
        term.writeln(`${info.name} is connected.`);
        return;
      }
      await new Promise((r) => setTimeout(r, 500));
    }
  };

  const pairedList = async (): Promise<Pairing[]> => (cluster ? cluster.rpc("pairedNodes") : globalThis.tabernetes.pairedNodes());

  // unpair removes a paired node. It returns whether its agent was told: it
  // stops the node (or the kubectl) then and waits for docker rm.
  const unpair = async (name: string) => {
    const p = (await pairedList()).find((x) => x.name === name);
    if (cluster) await cluster.rpc("unjoin", name);
    else await globalThis.tabernetes.unjoin(name);
    unkeep(name);
    return !!p && sayGone(p).then(() => true, (e) => { console.warn(`tabernetes: telling ${name} that it is gone:`, e); return false; });
  };

  // The calls of the page (lib.ts). nodeReady(name) tells whether the node
  // is Ready in the cluster.
  const api = {
    // a shell on a node in this tab (nodeshell.ts)
    async shell(name: string, element: HTMLElement, options?: ShellOptions): Promise<NodeShell> {
      const n = nodes.find((x) => x.info.name === name && x.here);
      if (!n) throw new Error(`shell: ${name} is not a node in this tab`);
      if (n.pc!.connectionState !== "connected") throw new Error(`shell: ${name} ${n.pc!.connectionState === "failed" ? "ended" : "does not run yet"}`);
      return (n.pc as NodeVM).shell(element, { ...options, openTerm });
    },
    // what the nodes in this tab use (usage.ts)
    usage: async (): Promise<MachineUse[]> => (await Promise.all(nodes.filter((n) => n.here).map((n) => (n.pc as NodeVM).usage()))).flat(),
    async join({ here: inTab = false, cpus, verbose, log = () => {}, onProgress, keep: keepIt = false, relay: via = relay, docker, publish, advertise, remote: aGuest = false, kubelet, page, onChange }: AnyJoinOptions = {}, nodeReady?: (name: string) => Promise<boolean>): Promise<LocalNode | RemoteInvitation | JoiningNode> {
      if (aGuest) {
        if (inTab || keepIt || docker || publish || advertise !== undefined) throw new TypeError("join: remote is another browser, it goes with kubelet, page, relay and onChange only (for a docker node on another machine: publish)");
        let changed!: (c: RemoteChange) => Promise<void>;
        const ready = new Promise<string>((resolve, reject) => {
          let now: RemoteChange, asking = false;
          changed = async (c) => {
            now = c;
            if (c.state === "refused") reject(new Error(c.error));
            if (c.state === "removed") reject(new Error("the browser was removed"));
            if (c.state !== "joined" || asking) return;
            asking = true;
            // a browser that is gone may come back, with another name too
            for (; now.state === "joined"; await new Promise<void>((r) => { setTimeout(r, 250); })) {
              const { name } = now;
              if (await nodeReady!(name!).catch(() => false)) { resolve(name!); return; }
            }
            asking = false;
          };
        });
        ready.catch(() => {}); // the caller may never await it
        const p = await guest({ page, relay: via, kubelet, on: (c) => { changed(c).catch(() => {}); onChange?.(c); } });
        return { url: p.url, svg: qrSVG(p.url), ready, close: p.close };
      }
      if (kubelet !== undefined) throw new TypeError("join: kubelet goes with remote only, the other nodes have a real one");
      if (inTab) {
        if (keepIt || docker || publish || advertise !== undefined) throw new TypeError("join: here is a node in this tab, without docker, keep, publish and advertise");
        const { info, node } = await here(log, { cpus, verbose, progress: onProgress, pulled: (m) => log(`${pulledText(m)}\n`) });
        return { name: info.name, ready: node.whenReady };
      }
      if (advertise !== undefined && !/^[\w.:-]+(,[\w.:-]+)*$/.test(advertise)) throw new TypeError("join: advertise must be an IP address");
      const href = keepIt && relayURL(via);
      if (keepIt && !href) throw new TypeError(`join: ${BAD_RELAY}`);
      const { pc, open, info, p, port, token } = (keepIt ? await pair(href as string) : await offer()) as Awaited<ReturnType<typeof offer>> & Pick<Awaited<ReturnType<typeof pair>>, "p">;
      const { name } = info;
      if (keepIt) keep(p, true);
      else {
        watch(pc, name, open);
        nodes.push({ pc, info });
        render();
      }
      // The node is there as long as this tab dials it or its connection may
      // come up; unjoin, reset and poweroff end both.
      const ready = (async () => {
        for (let up = false; ; await new Promise((r) => setTimeout(r, up ? 1000 : 250))) {
          if (keepIt ? !paired.has(name) : !nodes.some((n) => n.pc === pc)) throw new Error(`${name} was removed`);
          if (!keepIt && !alive(pc)) throw new Error(`the connection to ${name} failed`);
          up = nodes.some((n) => n.info.name === name && n.pc?.connectionState === "connected");
          if (up && await nodeReady!(name)) return;
        }
      })();
      ready.catch(() => {}); // the caller may never await it
      let accepted = false;
      return {
        name,
        command: dockerRun({ image: container, info, port, token, keep: keepIt, publish: publish ?? (keepIt || !!advertise), advertise }),
        ready,
        async accept(answer: string) {
          if (keepIt) throw new Error("accept: a node of join({ keep: true }) answers through the relay");
          if (accepted) throw new Error(`accept: ${name} has its answer already`);
          const sdp = await answerSDP(String(answer));
          if (!sdp) throw new TypeError("accept: not the accept line of a node");
          await pc.setRemoteDescription({ type: "answer", sdp });
          accepted = true;
          return ready;
        },
      };
    },
    async unjoin(name: string) {
      if ((await pairedList()).some((p) => p.name === name)) {
        await unpair(name);
        return;
      }
      const gone = nodes.filter((n) => n.info.name === name);
      if (gone[0]?.guest) { gone[0].guest(); return; }
      if (!gone.length) throw new Error(`unjoin: ${name} is not a node of join`);
      if (cluster) {
        await cluster.rpc("nodeLeft", name);
        cluster.dataChannels.delete(name);
      } else globalThis.tabernetes.dropNode(name);
      for (const n of gone) {
        if (pending === n) pending = null;
        n.pc?.close();
        nodes.splice(nodes.indexOf(n), 1);
      }
      render();
    },
  };

  const builtins: TerminalBuiltins = {
    async join(args, { term, ask, active }) {
      let keepIt = false, kubectl = false, inTab = false, aGuest = false, docker = false, kubelet = "virtual", verbose = false, cpus: number | undefined, via = relay;
      for (let i = 0; i < args.length; i++) {
        if (args[i] === "--help" || args[i] === "-h") { help(term); return; }
        if (args[i] === "--keep") keepIt = true;
        else if (args[i] === "--kubectl") kubectl = true;
        else if (args[i] === "--here") inTab = true;
        else if (args[i] === "--remote") aGuest = true;
        else if (args[i] === "--docker") docker = true;
        else if (args[i] === "--kubelet" && args[i + 1]) { aGuest = true; kubelet = args[++i]; }
        else if (args[i].startsWith("--kubelet=")) { aGuest = true; kubelet = args[i].slice(10); }
        else if (args[i] === "--verbose") inTab = verbose = true;
        else if (args[i] === "--cpus" && args[i + 1]) { inTab = true; cpus = Number(args[++i]); }
        else if (args[i].startsWith("--cpus=")) { inTab = true; cpus = Number(args[i].slice(7)); }
        else if (args[i] === "--relay" && args[i + 1]) { keepIt = true; via = args[++i]; }
        else if (args[i].startsWith("--relay=")) { keepIt = true; via = args[i].slice(8); }
        else {
          term.writeln(`${USAGE}, or join --help`);
          return;
        }
      }
      if ([inTab, aGuest, kubectl, docker].filter(Boolean).length > 1) {
        term.writeln("join: --docker, --remote, --here and --kubectl do not go together");
        return 1;
      }
      if (inTab) {
        try { return await joinHere({ cpus, verbose }, { term, active }); } catch (e) {
          term.writeln(`join: ${(e as Error).message}`);
          return 1;
        }
      }
      if (aGuest) {
        try { return await joinGuest(via, kubelet, { term, active }); } catch (e) {
          term.writeln(`join: ${(e as Error).message}`);
          return 1;
        }
      }
      if (kubectl) return joinPaired(via, { term, active }, true);
      if (keepIt) return joinPaired(via, { term, active });
      if (pending) {
        // The node never answered (docker run failed, accept line lost): start over.
        term.writeln(DIM(`dropping the pending join for ${pending.info.name}`));
        pending.pc.close();
        nodes.splice(nodes.indexOf(pending), 1);
        pending = null;
        render();
      }
      const { pc, open, info, port, token } = await offer();
      if (!active()) { pc.close(); return; } // Ctrl-C while preparing
      watch(pc, info.name, open);
      pending = { pc, info };
      globalThis.tabernetesLastJoin = { token, port, name: info.name };
      nodes.push(pending);
      render();

      term.writeln(`Start a node on a machine with docker (Linux, macOS or Windows):`);
      term.writeln("");
      term.writeln(B(`docker run --rm -it -p 127.0.0.1:${port}:${port}/udp --name tabernetes-${info.name} \\`));
      term.writeln(B(`  ${NODE_FLAGS} \\`));
      term.writeln(B(`  ${container} \\`));
      term.writeln(B(`  ${token}`));
      term.writeln("");
      term.writeln(`Docker on another machine? Publish the port on all interfaces: ${B(`-p ${port}:${port}/udp`)}.`);
      term.writeln(`- A server with a public IP needs nothing else, not even a firewall rule: the node`);
      term.writeln(`  sends to the browser too, so the firewall of the server lets the browser in.`);
      term.writeln(`- In your network, add ${B("--advertise <LAN IP of that machine>")} before the token:`);
      term.writeln(DIM(`  docker run ... -p ${port}:${port}/udp ... ${container} --advertise 192.168.x.y <token>`));
      term.writeln("");
      if (navigator.clipboard?.writeText) {
        const cmd = dockerRun({ image: container, info, port, token });
        await navigator.clipboard.writeText(cmd).then(() => term.writeln(DIM("(the docker command was copied to your clipboard)")), () => {});
      }
      term.writeln(`The node prints an ${B("accept ...")} line. Paste it here, or press Ctrl-C and run ${B("accept ...")} later.`);
      const me = pending;
      for (;;) {
        let answer: string;
        try { answer = await ask("accept line: "); } catch { return; }
        if (pending !== me) return; // another join replaced this one
        if (answer.trim() && await finish(answer, term)) return;
      }
    },

    async unjoin(args, { term }) {
      if (args[0] === "--help" || args[0] === "-h") {
        term.writeln(`usage: unjoin <name>   remove a node of join --keep, --here or --remote, or the access of join --kubectl`);
        return;
      }
      const name = args[0];
      if (!name) { term.writeln(`usage: unjoin <node>`); return; }
      if (nodes.some((n) => (n.here || n.guest) && n.info.name === name)) {
        await api.unjoin(name);
        term.writeln(`${name} is gone.`);
        return;
      }
      let told;
      try { told = await unpair(name); } catch (e) {
        term.writeln((e as Error).message);
        return;
      }
      const rm = B(`docker rm -f tabernetes-${name}`);
      if (name.startsWith("kubectl-")) {
        term.writeln(`The token of ${name} is void. ${told ? "Its container stopped" : "Its container still runs"}, remove it: ${rm}`);
        return;
      }
      term.writeln(`${name} is gone from the cluster. ${told ? "Its container stopped the node" : "Its container still waits for the browser"}, remove it: ${rm}`);
    },

    async accept(args, { term }) {
      if (!pending) { term.writeln(`Nothing to accept. Run ${B("join")} first.`); return; }
      if (!args[0]) { term.writeln(`usage: accept <answer>`); return; }
      await finish(args[0], term);
    },
  };
  return { builtins, api, close };
}
