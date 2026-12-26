// The functions that a visitor needs first, by name, in hot.txt: train.mjs
// writes it, and split.mjs reads it. A line is a package or a type, and what
// ran of it. The functions of ALWAYS are not in it.
import fs from "node:fs";

// Code that must not wait: the runtime, the packages that it and JavaScript
// call into, and our own, whose functions JavaScript calls. The linker writes
// "_" for every character of a name that is no letter, digit or dot.
export const ALWAYS = new RegExp(`^(${[
  "runtime|internal_\\w+|syscall|syscall_js|sync|sync_atomic|reflect|math|math_bits|unsafe|time|errors|unicode_utf8|main|type_",
].join("|")})\\.|^[^.]*$`); // without a dot: assembly and the start of the program

const LISTS = ["first", "later", "named"];

export function writeHot(file, names, lists) {
  let out = "# The functions that a visitor needs first. Written by `mise run train`, read by split.mjs.\n";
  for (const list of LISTS) {
    const groups = new Map();
    for (const i of lists[list]) {
      if (ALWAYS.test(names[i])) continue;
      const dot = names[i].lastIndexOf(".") + 1, group = names[i].slice(0, dot);
      if (!groups.has(group)) groups.set(group, new Set());
      groups.get(group).add(names[i].slice(dot));
    }
    out += `[${list}]\n`;
    for (const group of [...groups.keys()].sort()) out += `${group} ${[...groups.get(group)].sort().join(" ")}\n`;
  }
  fs.writeFileSync(file, out);
}

// readHot returns the lists with the numbers of the functions, and how many of
// the names the binary does not have.
export function readHot(file, names) {
  const byName = new Map();
  names.forEach((n, i) => {
    if (byName.has(n)) byName.get(n).push(i);
    else byName.set(n, [i]);
  });
  const lists = {};
  let list, total = 0, gone = 0;
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    if (!line || line[0] === "#") continue;
    if (line[0] === "[") {
      list = lists[line.slice(1, -1)] = [];
      continue;
    }
    const [group, ...rest] = line.split(" ");
    for (const n of rest) {
      const found = byName.get(group + n);
      total++;
      if (found) list.push(...found);
      else gone++;
    }
  }
  for (const l of LISTS) if (!lists[l]) throw new Error(`${file} has no [${l}]`);
  return { ...lists, total, gone };
}
