// The kitty under the boot log: it peeks over the edge of a browser tab, and the tab holds what a bug report needs:
// how long the boot took, the versions and where the source is. The title of the tab is the node of this tab.
// Each character is two pixels, one above the other (▀ with two colors), so the pixels are square in a terminal
// whose cells are twice as high as wide.

// The head; its chin is behind the edge of the tab.
const ART = `
..b.......b..
..bb.....bb..
..bPb...bPb..
..bBBBBBBBb..
.bBBBBBBBBBb.
.bBWDBBBWDBb.
GGBBBBPBBBBGG
.bBBBDBDBBBb.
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

const WIDTH = ART[0].length;
// the edge of the tab
const EDGE = (s: string) => `\x1b[38;2;92;99;112m${s}\x1b[0m`;
// where the kitty sits, from the right end of the tab
const RIGHT = 4;
const INDENT = "  ";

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

/** A line in the tab: a dim label and its text. */
export interface KittyLine { label: string; text: string }

// kitty gives the lines of the terminal: the kitty over a tab with the title and the lines in it. A terminal that is
// too narrow for it gets only the lines.
export function kitty(title: string, lines: KittyLine[], cols: number): string[] {
  const label = Math.max(...lines.map((l) => l.label.length)) + 2;
  const texts = lines.map((l) => `\x1b[2m${l.label.padEnd(label)}\x1b[0m${l.text}`);
  const inner = Math.max(...lines.map((l) => label + visible(l.text).length), visible(title).length + 4 + WIDTH + RIGHT);
  if (INDENT.length + inner + 4 > cols) return texts;
  // ╭─ title ──── ... ─╮ with the kitty above its right part, and its paws on the edge
  const at = inner + 3 - RIGHT - WIDTH;
  const paw = `\x1b[38;2;${COLORS.B}m▀▀\x1b[0m`;
  const top = EDGE(`╭─ `) + title + EDGE(` ${"─".repeat(at - 2 - visible(title).length)}`) + paw + EDGE("─────") + paw +
    EDGE(`${"─".repeat(inner - at - 8)}╮`);
  return [
    ...kittyRows().map((row) => INDENT + " ".repeat(at) + row),
    INDENT + top,
    ...texts.map((t, i) => INDENT + EDGE("│ ") + t + " ".repeat(inner - label - visible(lines[i].text).length) + EDGE(" │")),
    INDENT + EDGE(`╰${"─".repeat(inner + 2)}╯`),
  ];
}

/** The text without its escape sequences. */
const visible = (s: string) => s.replace(/\x1b\[[\d;]*m/g, "");
