// A real node in this tab (join --here): the node image of join, with the
// unmodified kubelet, containerd, crun, kube-proxy and flannel, runs in a VM
// like a pod (vm.js, podworker.js), on a kernel that has what a node needs
// (cgroups, bridge, VXLAN, netfilter, overlayfs).
//
// There is no WebRTC. The network card of the VM ends in its worker: a
// connection to 100.80.0.1:6443 goes to the kube-apiserver, the kube-apiserver
// reaches the kubelet on port 10250, and what a node sends to another node
// (VXLAN of flannel, for example) goes from worker to worker over a
// BroadcastChannel, also between tabs (nodeNetwork in nodenet.js).
import { openShell } from "./nodeshell.js";
import { mirrorEndpoint, mirrorsOf } from "../vm/api/images.mjs";
import { vmAPI } from "../ctab/vm.js";

// As much as a WebAssembly memory can have: the kernel takes it only when the node
// needs it. What the containers write is in there (overlayfs on a tmpfs), but not
// their images (nodeimages.js).
const MEMORY = 4 * 2 ** 30;
// Where the browser allows it (isolated.js) and the computer has them. Each one costs memory
// and time all the while, so more than that are there for who asks.
const CPUS = 4;
/** how many a machine can have: the kernel is built for so many */
export const MAX_CPUS = 8;
const KUBELET = 10250;

// nodeVM starts a node. info: name and ip of prepareJoin, token: for the
// agent (node/agent/vm.go), cpus: how many CPUs it may use, verbose: whether
// the agent shows all that the kubelet and containerd log. It returns an object that join.ts uses in place of
// an RTCPeerConnection: connectionState, onconnectionstatechange, close(),
// ready (the kubelet has the node Ready), error (why it ended) and open(label) for the connections to the kubelet.
// onChannel(channel) gets the connections of the node to the kube-apiserver,
// log(text) the output of the agent, progress({loaded, total}) the bytes of the image while it downloads.
// uplink: a MessagePort for the flows between its pods and those of the tabs (nodePeer in links.js).
/**
 * @typedef {object} NodeVM
 * @property {RTCPeerConnectionState} connectionState
 * @property {string} error
 * @property {boolean} ready
 * @property {(() => void) | null} onconnectionstatechange
 * @property {(label?: string) => Promise<any>} open
 * @property {() => void} close
 * @property {() => Promise<{name: string, cpu: number, memory: number, received: number, sent: number}[]>} usage
 * @property {(element: HTMLElement, options: {command?: string[], openTerm: Function}) => Promise<{terminal: any, exited: Promise<number>, close: () => void}>} shell
 */
/**
 * @param {{vm: any, image: string, registry?: any, info: {name: string, ip: string, caHash: string}, token: string, cpus?: number,
 *   verbose?: boolean, uplink: MessagePort, onChannel: (channel: any) => void, log: (text: string) => void,
 *   progress?: (p: {loaded: number, total: number}) => void, pulled?: (m: {present: boolean, size: number, ms: number}) => void}} o
 * @returns {NodeVM}
 */
export function nodeVM({ vm, image, registry, info, token, cpus = CPUS, verbose = false, uplink, onChannel, log, progress, pulled }) {
  const node = { connectionState: "new", error: "", ready: false, onconnectionstatechange: null, open, close, usage: () => api.usage(), shell: (element, options) => openShell(handle, element, options) };
  let tail = "";
  const state = (s) => {
    if (node.connectionState === "closed" || node.connectionState === s) return;
    node.connectionState = s;
    node.onconnectionstatechange?.();
  };
  const failed = (why) => {
    if (node.connectionState === "closed") return;
    node.error = why;
    state("failed");
    void handle.stop();
  };

  // The control plane asks for a connection to the kubelet ("kubelet:10250").
  function open() {
    return new Promise((resolve, reject) => {
      if (!["new", "connecting", "connected"].includes(node.connectionState)) { reject(new Error("the node is gone")); return; }
      const ch = channel("kubelet");
      ch.conn = handle.connect(KUBELET, () => { ch.opened(); resolve(ch); }, ch.data, ch.close,
        () => { ch.gone(); reject(new Error("the kubelet does not answer")); });
    });
  }
  function close() {
    if (node.connectionState === "closed") return;
    state("closed");
    void handle.stop();
  }

  const api = vmAPI({ ...vm, registry, node: true });
  const handle = api.start({
    node: true, cluster: info.caHash, mirrors: Object.fromEntries(Object.entries(mirrorsOf(registry)).map(([domain, m]) => [domain, mirrorEndpoint(m)])),
    hostname: info.name, ip: info.ip, gateway: "100.80.0.1", memory: MEMORY, cpus,
    resolvConf: "nameserver 100.80.0.1\n",
    hosts: `127.0.0.1\tlocalhost\n${info.ip}\t${info.name}\n`,
    containers: [{ name: "node", image, args: [token], env: verbose ? ["TABERNETES_VERBOSE=1"] : [], console: true, pullPolicy: "IfNotPresent" }],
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
      tail = (tail + text).slice(-1000);
      node.ready ||= tail.includes(`${info.name} is Ready`); // reportReady in vm.go
      log(text);
    },
    log: () => {},
    exit: (i, code, message) => failed(message || `the node ended with exit code ${code}`),
    error: failed,
    dial(id) {
      const ch = channel("api");
      ch.conn = handle.accept(id, ch.data, ch.close, ch.gone);
      ch.opened();
      onChannel(ch);
    },
  });
  handle.uplink(uplink);
  return node;
}

// channel is a TCP connection of the VM as far as pipe (tabs.ts) and dcConn
// (k8s/tabernetes/tunnel.go) use an RTCDataChannel. What comes before
// onmessage is set waits.
function channel(label) {
  const waiting = [];
  let onmessage = null;
  const ch = {
    label, binaryType: "arraybuffer", bufferedAmount: 0, bufferedAmountLowThreshold: 0,
    readyState: "connecting", onclose: null, conn: null,
    get onmessage() { return onmessage; },
    set onmessage(fn) {
      onmessage = fn;
      while (onmessage && waiting.length) onmessage({ data: waiting.shift() });
    },
    send(data) { ch.conn.write(new Uint8Array(data.buffer ?? data, data.byteOffset ?? 0, data.byteLength)); },
    close() {
      if (ch.readyState === "closed") return;
      ch.conn?.close();
      ch.gone();
    },
    opened() { ch.readyState = "open"; },
    data(bytes) {
      // a segment may be a part of the buffer of its frame (wire in podworker.js)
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
