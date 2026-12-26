// createInterface of node:readline, as far as Watch uses it: a "line" event for each
// line of a stream, and "close" at its end.
import { EventEmitter } from "events";

export function createInterface(input) {
  const lines = new EventEmitter();
  const decoder = new TextDecoder();
  let rest = "";
  input.on("data", (chunk) => {
    const parts = (rest + decoder.decode(chunk, { stream: true })).split("\n");
    rest = parts.pop();
    for (const line of parts) lines.emit("line", line);
  });
  input.on("end", () => {
    if (rest) lines.emit("line", rest);
    lines.emit("close");
  });
  return lines;
}
