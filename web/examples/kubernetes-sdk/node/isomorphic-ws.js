// Exec, Attach and PortForward of the client open their WebSockets with the package
// isomorphic-ws. Here they go to the cluster of the page.
import { Buffer } from "buffer";

let open = () => { throw new Error("useWebSocket(cluster.api.WebSocket) comes first"); };

export const useWebSocket = (Socket) => { open = (...args) => new Socket(...args); };

// The client calls it with new, and with certificates as the third argument, which a
// page does not need.
export default function WebSocket(url, protocols) {
  const ws = open(url, protocols);
  ws.binaryType = "arraybuffer";
  // The client knows bytes only as a Buffer.
  return Object.defineProperty(ws, "onmessage", {
    set(fn) { ws.addEventListener("message", ({ data }) => fn({ data: typeof data === "string" ? data : Buffer.from(data) })); },
  });
}
WebSocket.OPEN = 1;
