const DIM = (s: string) => `\x1b[2m${s}\x1b[0m`;

// progressLine is the row of a download in the terminal; it replaces the one before it. what: its
// text and a shorter one for a narrow terminal. total is 0 when it is not known. It must fit into one
// row: once it wraps, \r only returns to the start of the last row and every update adds a new line.
export function progressLine(cols: number, [long, short]: string[], loaded: number, total: number) {
  const mb = `${(loaded / 1048576).toFixed(1)}${total ? "/" + (total / 1048576).toFixed(1) : ""} MB`;
  const room = (what: string) => cols - 1 - what.length - mb.length - 4; // spaces and brackets
  const what = room(long) < 10 ? short : long;
  const w = Math.max(0, Math.min(30, room(what)));
  const f = total ? Math.min(w, Math.round((loaded / total) * w)) : 0;
  return `\r\x1b[K${DIM(what)} ${w ? `[${"#".repeat(f)}${" ".repeat(w - f)}] ` : ""}${mb}`;
}
