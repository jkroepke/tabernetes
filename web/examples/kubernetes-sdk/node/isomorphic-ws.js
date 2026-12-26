// Exec, Attach and PortForward of the client open their WebSockets with the package
// isomorphic-ws. Here they go to the cluster of the page.
import { Buffer } from "buffer";

const key = Symbol.for("tabernetes.sdk.WebSocket"); // a global, as in undici.js

export const useWebSocket = (Socket) => { globalThis[key] = Socket; };

// A WebSocket of a browser has no headers: the token of the user goes into the protocols.
function withToken(protocols, authorization) {
  const token = authorization?.match(/^Bearer (.+)$/)?.[1];
  if (!token) return protocols;
  const encoded = Buffer.from(token).toString("base64").replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
  return [`base64url.bearer.authorization.k8s.io.${encoded}`, ...[protocols ?? []].flat()];
}

// The client calls it with new, and with the options of Node.js as the third argument.
export default function WebSocket(url, protocols, options) {
  if (!globalThis[key]) throw new Error("useWebSocket(cluster.api.WebSocket) comes first");
  const ws = new globalThis[key](url, withToken(protocols, options?.headers?.Authorization));
  ws.binaryType = "arraybuffer";
  // The client knows bytes only as a Buffer.
  return Object.defineProperty(ws, "onmessage", {
    set(fn) { ws.addEventListener("message", ({ data }) => fn({ data: typeof data === "string" ? data : Buffer.from(data) })); },
  });
}
WebSocket.OPEN = 1;
