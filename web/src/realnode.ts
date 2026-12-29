// The real node that another browser runs for the cluster (join --remote --kubelet real): the VM of
// join --here (vmnode.ts), whose connections go over the WebRTC connection of guest.ts.
import type { NodeMessage, NodeState } from "./guest.ts";
import { pipe } from "./tabs.ts";
import { nodeVM } from "../../ntab/vmnode.ts";
import type { VMOptions } from "./types.ts";
import type { Wire } from "./wire.ts";

// What the control plane tells the VM of a real node about its flows (peer in links.ts). Its worker
// takes many more messages, which are not for a cluster in another browser.
const FLOWS = new Set(["link", "unlink", "forward", "answer", "refuse", "drop"]);

// ownUplink is the port for the worker of a real node: only FLOWS come through.
function ownUplink(port: MessagePort) {
  const { port1, port2 } = new MessageChannel();
  port1.onmessage = ({ data }) => port.postMessage(data);
  port.onmessage = ({ data }) => { if (FLOWS.has(data?.type)) port1.postMessage(data, data.type === "link" ? [data.port] : []); };
  return { port: port2, close() { port1.close(); port.close(); } };
}

// realNode runs the real node that the cluster gave this page (m: "node" of inviteGuest) on the
// connection pc. tell({text, ready}) says how far it is, ended(error) that it is over. Returns
// {close, packet(m): a packet of another node, use(pc): it goes on over another connection}. The connections
// between the kubelet and the kube-apiserver end with a connection, and both make new ones.
export function realNode(m: NodeMessage, { pc, link, vm, tell, ended }: { pc: RTCPeerConnection; link: Wire; vm: VMOptions; tell: (state: NodeState) => void; ended: (error: string) => void }) {
  const { info, token, image, images, internet } = m.start;
  // A network of its own: the cluster may be in this browser too, and its nodes would get each packet twice.
  const cluster = `guest-${crypto.randomUUID()}`, nodes = new BroadcastChannel(`tabernetes-nodes-${cluster}`);
  nodes.onmessage = ({ data }) => { if (!link.full) link.send({ t: "packet", to: data.to, packet: data.packet }); };
  const uplink = ownUplink(m.uplink);
  let up = false, closed = false;
  // connect carries what the VM sends and gets on a data channel of its own
  const connect = (dc: RTCDataChannel, conn: Promise<RTCDataChannel>) => {
    const { port1, port2 } = new MessageChannel();
    pipe(dc, port1); // at once: the first bytes may be there already
    conn.then((ch) => pipe(ch, port2), () => { port2.postMessage(null); port2.close(); });
  };
  const node = nodeVM({
    vm: { ...vm, images, internet }, image, token, info: { ...info, caHash: cluster }, uplink: uplink.port,
    onChannel(ch: RTCDataChannel) {
      let dc;
      try { dc = pc.createDataChannel("api"); } catch { ch.close(); return; } // closed, and the next one is not there yet
      connect(dc, Promise.resolve(ch));
    },
    log: () => { if (node.ready && !up) { up = true; tell({ text: "", ready: true }); } },
    progress: ({ loaded, total }: { loaded: number; total: number }) => tell({ text: `It downloads the node image: ${Math.round(loaded / 1e6)} of ${Math.round(total / 1e6)} MB.` }),
    pulled: () => tell({ text: "It starts." }),
  });
  const use = (now: RTCPeerConnection) => {
    pc = now;
    pc.ondatachannel = ({ channel }) => connect(channel, node.open(channel.label));
  };
  use(pc);
  node.onconnectionstatechange = () => { if (!closed && node.connectionState === "failed") ended(node.error || "the node ended"); };
  return {
    packet: ({ to, packet }: { to: number; packet: Uint8Array }) => nodes.postMessage({ to, packet }),
    use,
    close() { closed = true; node.close(); nodes.close(); uplink.close(); },
  };
}
