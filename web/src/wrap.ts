// wrap breaks a line of text between its words, so that it fits a terminal
// with so many columns: xterm.js breaks in the middle of a word. The next
// lines keep the indent. Escape sequences for colors take no room.
export function wrap(line: string, columns: number) {
  const width = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "").length;
  const indent = line.match(/^ */)![0];
  const lines: string[] = [];
  let row = "";
  for (const word of line.slice(indent.length).split(/(?<= )(?=[^ ])/)) {
    if (row && indent.length + width(row + word.trimEnd()) > columns) {
      lines.push(indent + row.trimEnd());
      row = "";
    }
    row += word;
  }
  return [...lines, indent + row];
}
