// The kitty under the boot log, with what a bug report needs beside it: how long the boot took, the versions and
// where the source is. Each character is two pixels, one above the other (▀ with two colors), so the pixels
// are square in a terminal whose cells are twice as high as wide.

const ART = `
..b.......b..
..bb.....bb..
..bPb...bPb..
..bBBBBBBBb..
.bBBBBBBBBBb.
.bBWDBBBWDBb.
GGBBBBPBBBBGG
.bBBBDBDBBBb.
..bBBBBBBBb..
...bbbbbbb...
`.trim().split("\n");

// Kubernetes blue, a darker one for the outline, and the eyes, the nose and the whiskers.
const COLORS: Record<string, string> = {
  B: "50;108;229",
  b: "36;80;180",
  P: "249;168;212",
  W: "255;255;255",
  D: "20;24;32",
  G: "201;209;217",
};

const INDENT = "  ";
const GAP = "   ";
const WIDTH = ART[0].length;

/** The rows of the kitty, without a line end. */
export const kittyRows = (): string[] => {
  const rows: string[] = [];
  for (let y = 0; y < ART.length; y += 2) {
    let row = "";
    for (let x = 0; x < WIDTH; x++) {
      const top = COLORS[ART[y][x]], bottom = COLORS[ART[y + 1]?.[x]];
      if (top && bottom) row += `\x1b[38;2;${top};48;2;${bottom}m▀\x1b[0m`;
      else if (top) row += `\x1b[38;2;${top}m▀\x1b[0m`;
      // ▄ leaves a hairline above it in the DOM renderer of xterm.js: the cell is the color, and the upper half is
      // the background of the terminal, by inverse video.
      else if (bottom) row += `\x1b[7;38;2;${bottom}m▀\x1b[0m`;
      else row += " ";
    }
    rows.push(row);
  }
  return rows;
};

/** A line beside the kitty: a dim label and its text. */
export interface KittyLine { label: string; text: string }

// kitty gives the lines of the terminal: the kitty with the lines beside it, centred. A terminal that is too narrow
// for both gets only the lines.
export function kitty(lines: KittyLine[], cols: number): string[] {
  const label = Math.max(...lines.map((l) => l.label.length)) + 2;
  const texts = lines.map((l) => `\x1b[2m${l.label.padEnd(label)}\x1b[0m${l.text}`);
  const longest = Math.max(...lines.map((l) => label + visible(l.text).length));
  const rows = kittyRows();
  if (INDENT.length + WIDTH + GAP.length + longest > cols) return texts;
  const first = Math.floor((rows.length - texts.length) / 2);
  return rows.map((row, i) => {
    const text = texts[i - first];
    return text ? INDENT + row + GAP + text : INDENT + row;
  });
}

/** The text without its escape sequences. */
const visible = (s: string) => s.replace(/\x1b\[[\d;]*m/g, "");
