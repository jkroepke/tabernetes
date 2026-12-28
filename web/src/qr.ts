// The QR code of a URL, as an SVG for a page and as text for a terminal.
import qrcode from "qrcode-generator";

const QUIET = 4; // the empty modules around it that readers need

function matrix(text: string) {
  const qr = qrcode(0, "L"); // 0: as small as the text allows
  qr.addData(text);
  qr.make();
  const n = qr.getModuleCount(), size = n + 2 * QUIET;
  const at = (i: number) => i - QUIET;
  return { size, dark: (r: number, c: number) => at(r) >= 0 && at(r) < n && at(c) >= 0 && at(c) < n && qr.isDark(at(r), at(c)) };
}

// qrSVG is an <svg> element as text. It has its own white background, so it can be
// read on a dark page too.
export function qrSVG(text: string) {
  const { size, dark } = matrix(text);
  let d = "";
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      let n = 0;
      while (dark(r, c + n)) n++;
      if (n) d += `M${c} ${r}h${n}v1h-${n}z`;
      c += n;
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges" role="img" aria-label="QR code"><path fill="#fff" d="M0 0h${size}v${size}H0z"/><path d="${d}"/></svg>`;
}

// qrLines are the lines of it for a terminal: a character has two modules, one above the other.
export function qrLines(text: string) {
  const { size, dark } = matrix(text), lines: string[] = [];
  const color = (r: number, c: number) => (r < size && dark(r, c) ? "0;0;0" : "255;255;255");
  for (let r = 0; r < size; r += 2) {
    let line = "";
    for (let c = 0; c < size; c++) line += `\x1b[38;2;${color(r, c)};48;2;${color(r + 1, c)}m\u2580`;
    lines.push(`${line}\x1b[0m`);
  }
  return lines;
}
