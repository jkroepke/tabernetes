// A real node in this tab (join --here): the node image of join, with the
// unmodified kubelet, containerd, crun, kube-proxy and flannel, runs in a VM
// like a pod (vm.ts, podworker.ts), on a kernel that has what a node needs
// (cgroups, veth, VXLAN, netfilter, overlayfs).
//
// There is no WebRTC. The network card of the VM ends in its worker: a
// connection to 100.80.0.1:6443 goes to the kube-apiserver, the kube-apiserver
// reaches the kubelet on port 10250, and what a node sends to another node
// (VXLAN of flannel, for example) goes from worker to worker over a
// BroadcastChannel, also between tabs (nodeNetwork in nodenet.ts).
import { openShell, type ShellOptions } from "./nodeshell.ts";
import { mirrorEndpoint } from "../vm/api/images.ts";
import { allMirrorsIn } from "../ctab/connections.ts";
import { vmAPI } from "../ctab/vm.ts";
import type { Bytes, Conn, Handle, MachineUse, VMOptions } from "../ctab/types.ts";

// As much as a WebAssembly memory can have: the kernel takes it only when the node
// needs it. What the containers write is in there (overlayfs on a tmpfs), but not
// their images (nodeimages.ts).
const MEMORY = 4 * 2 ** 30;
// Where the browser allows it (isolated.ts) and the computer has them. Each one costs memory
// and time all the while, so more than that are there for who asks.
const CPUS = 4;
/** how many a machine can have: the kernel is built for so many */
export const MAX_CPUS = 8;
const KUBELET = 10250;

/** What stands for an RTCPeerConnection to a node in this tab (join.ts). */
export interface NodeVM {
  connectionState: RTCPeerConnectionState;
  /** why it ended */
  error: string;
  /** the kubelet has the node Ready */
  ready: boolean;
  /** resolves with `ready`, and rejects when the node ends before */
  whenReady: Promise<void>;
  onconnectionstatechange: (() => void) | null;
  /** a connection to the kubelet */
  open(label?: string): Promise<RTCDataChannel>;
  close(): void;
  usage(): Promise<MachineUse[]>;
  shell(element: HTMLElement, options: ShellOptions): ReturnType<typeof openShell>;
}
export interface NodeOptions {
  vm: VMOptions;
  image: string;
  /** of prepareJoin */
  info: { name: string; ip: string; caHash: string };
  /** for the agent (node/agent/vm.go) */
  token: string;
  /** how many CPUs it may use */
  cpus?: number;
  /** whether its pods get the persistent volumes of this browser: those of the cluster are here */
  volumes?: boolean;
  /** a volume could not be saved: again after a minute, as long as it lasts */
  unsaved?(volume: string, message: string): void;
  /** whether the agent shows all that the kubelet and containerd log */
  verbose?: boolean;
  /** for the flows between its pods and those of the tabs (nodePeer in links.ts) */
  uplink: MessagePort;
  /** gets the connections of the node to the kube-apiserver */
  onChannel(channel: RTCDataChannel): void;
  /** gets the output of the agent */
  log(text: string): void;
  /** gets the bytes of the image while it downloads */
  progress?(p: { loaded: number; total: number }): void;
  pulled?(m: { present: boolean; size: number; ms: number }): void;
}

/** Starts a node. */
export function nodeVM({ vm, image, info, token, cpus = CPUS, verbose = false, volumes = false, unsaved, uplink, onChannel, log, progress, pulled }: NodeOptions): NodeVM {
  let isReady!: () => void, isOver!: (e: Error) => void;
  const whenReady = new Promise<void>((resolve, reject) => { isReady = resolve; isOver = reject; });
  whenReady.catch(() => {}); // the caller may never await it
  const node: NodeVM = { connectionState: "new", error: "", ready: false, whenReady, onconnectionstatechange: null, open, close, usage: () => api.usage(), shell: (element, options) => openShell(handle, element, options) };
  let tail = "";
  const state = (s: RTCPeerConnectionState) => {
    if (node.connectionState === "closed" || node.connectionState === s) return;
    node.connectionState = s;
    if (s === "failed" || s === "closed") isOver(new Error(`${info.name} ended: ${node.error || "it was removed"}`));
    node.onconnectionstatechange?.();
  };
  const failed = (why: string) => {
    if (node.connectionState === "closed") return;
    node.error = why;
    state("failed");
    void handle.stop();
  };

  // The control plane asks for a connection to the kubelet ("kubelet:10250").
  function open() {
    return new Promise<RTCDataChannel>((resolve, reject) => {
      if (!["new", "connecting", "connected"].includes(node.connectionState)) { reject(new Error("the node is gone")); return; }
      const ch = channel("kubelet");
      ch.conn = handle.connect(KUBELET, () => { ch.opened(); resolve(ch as object as RTCDataChannel); }, ch.data, ch.close,
        () => { ch.gone(); reject(new Error("the kubelet does not answer")); });
    });
  }
  function close() {
    if (node.connectionState === "closed") return;
    state("closed");
    void handle.stop();
  }

  // The agent finds the key in its environment. An older one does not look, and has no volumes.
  const volumeKey = volumes ? crypto.randomUUID() : undefined;
  const env = [...(verbose ? ["TABERNETES_VERBOSE=1"] : []), ...(volumeKey ? [`TABERNETES_VOLUMES=${volumeKey}`] : [])];
  const api = vmAPI({ ...vm, node: true });
  const handle: Handle = api.start({
    node: true, volumeKey, cluster: info.caHash, mirrors: Object.fromEntries(Object.entries(allMirrorsIn(vm.images)).map(([domain, all]) => [domain, all.map(mirrorEndpoint)])),
    hostname: info.name, ip: info.ip, gateway: "100.80.0.1", memory: MEMORY, cpus,
    resolvConf: "nameserver 100.80.0.1\n",
    hosts: `127.0.0.1\tlocalhost\n${info.ip}\t${info.name}\n`,
    containers: [{ name: "node", image, args: [token], env, console: true, pullPolicy: "IfNotPresent" }],
    start: ["0"],
    // The packets go through the firewall one by one. The kubelet adds its first rule while it has
    // connections, and of two packets in one batch, Linux drops the second one of a connection that
    // conntrack does not know yet.
    sysctls: { "net.core.gro_normal_batch": "1" },
    config: {},
  }, {
    pulling: () => state("connecting"),
    progress: (p) => progress?.(p),
    pulled: (i, m) => { state("connecting"); pulled?.(m); },
    started: () => state("connected"),
    console(text) {
      tail += text; // with verbose, one piece may have more than what stays
      if (!node.ready && tail.includes(`${info.name} is Ready`)) { node.ready = true; isReady(); } // reportReady in vm.go
      tail = tail.slice(-1000);
      log(text);
    },
    log: () => {},
    unsaved(volume, message) {
      log(`The volume ${volume} is not saved: ${message}\n`);
      unsaved?.(volume, message);
    },
    exit: (i, code, message) => failed(message || `the node ended with exit code ${code}`),
    error: failed,
    dial(id) {
      const ch = channel("api");
      ch.conn = handle.accept(id, ch.data, ch.close, ch.gone);
      ch.opened();
      onChannel(ch as object as RTCDataChannel);
    },
  });
  handle.uplink(uplink);
  return node;
}

// channel is a TCP connection of the VM as far as pipe (tabs.ts) and dcConn
// (k8s/tabernetes/tunnel.go) use an RTCDataChannel. What comes before
// onmessage is set waits.
function channel(label: string) {
  const waiting: ArrayBuffer[] = [];
  let onmessage: ((e: { data: ArrayBuffer }) => void) | null = null;
  const ch = {
    label, binaryType: "arraybuffer", bufferedAmount: 0, bufferedAmountLowThreshold: 0,
    readyState: "connecting" as RTCDataChannelState, onclose: null as (() => void) | null, conn: null as Conn | null,
    get onmessage() { return onmessage; },
    set onmessage(fn) {
      onmessage = fn;
      while (onmessage && waiting.length) onmessage({ data: waiting.shift()! });
    },
    send(data: any) { ch.conn!.write(new Uint8Array(data.buffer ?? data, data.byteOffset ?? 0, data.byteLength)); },
    close() {
      if (ch.readyState === "closed") return;
      ch.conn?.close();
      ch.gone();
    },
    opened() { ch.readyState = "open"; },
    data(bytes: Bytes) {
      // a segment may be a part of the buffer of its frame (wire in podworker.ts)
      const data = bytes.byteLength === bytes.buffer.byteLength ? bytes.buffer : bytes.slice().buffer;
      if (onmessage) onmessage({ data });
      else waiting.push(data);
    },
    gone() {
      if (ch.readyState === "closed") return;
      ch.readyState = "closed";
      ch.onclose?.();
    },
  };
  return ch;
}
