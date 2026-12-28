// What the terminal needs on a phone or a tablet: its keyboard has no Tab,
// Ctrl, Esc or arrow keys, a tap and hold cannot paste into xterm.js, and
// xterm.js 6.0 does not scroll with a finger.

import type { Terminal } from "@xterm/xterm";

const BAR = 44; // height of the row of keys in px
const COLUMNS = 60; // that should fit on a narrow screen

// The keys: label, name for screen readers, and the keydown event of the key.
const keys: [label: string, name: string, init?: KeyboardEventInit][] = [
  ["Tab", "Tab", { key: "Tab", keyCode: 9 }],
  ["^C", "Control C", { key: "c", keyCode: 67, ctrlKey: true }],
  ["↑", "Up", { key: "ArrowUp", keyCode: 38 }],
  ["↓", "Down", { key: "ArrowDown", keyCode: 40 }],
  ["←", "Left", { key: "ArrowLeft", keyCode: 37 }],
  ["→", "Right", { key: "ArrowRight", keyCode: 39 }],
  ["Paste", "Paste"],
  ["Esc", "Escape", { key: "Escape", keyCode: 27 }],
  ["^D", "Control D", { key: "d", keyCode: 68, ctrlKey: true }],
  ["^R", "Control R", { key: "r", keyCode: 82, ctrlKey: true }],
];

// touchKeys puts a row of keys under the terminal when the finger is the main
// pointer of the device. It returns undefined elsewhere, and else
//   box           the element for the terminal, above the keys
//   fontSize()    the font size with which COLUMNS columns fit
//   attach(term)  connects the keys, after term.open(box)
export function touchKeys(el: HTMLElement, signal: AbortSignal) {
  if (!matchMedia("(pointer: coarse)").matches) return undefined;
  const box = document.createElement("div");
  const full = `calc(100% - ${BAR}px)`;
  box.style.cssText = `height:${full};background:#0d1117`;
  const bar = document.createElement("div");
  bar.className = "tabernetes-keys";
  bar.setAttribute("role", "toolbar");
  bar.setAttribute("aria-label", "Keys");
  bar.style.cssText = `display:flex;gap:6px;align-items:center;height:${BAR}px;padding:0 8px;box-sizing:border-box;overflow-x:auto;scrollbar-width:none;background:#161b22;border-top:1px solid #30363d`;
  el.append(box, bar);

  const attach = (term: Terminal) => {
    const input = term.textarea!;
    // The keyboard of Android composes each word, and xterm.js gets it when it
    // is finished. A key before that finishes it: xterm.js takes the text at
    // the keydown, and the keyboard forgets it with the focus.
    let composing = false;
    input.addEventListener("compositionstart", () => { composing = true; }, { signal });
    input.addEventListener("compositionend", () => { composing = false; }, { signal });
    const press = (init: KeyboardEventInit) => {
      const open = document.activeElement === input;
      input.dispatchEvent(new KeyboardEvent("keydown", { ...init, bubbles: true, cancelable: true }));
      if (composing) { input.blur(); if (open) input.focus(); }
    };
    const paste = async () => {
      try { term.paste(await navigator.clipboard.readText()); } catch { /* not allowed */ }
    };
    for (const [label, name, init] of keys) {
      const key = document.createElement("button");
      key.type = "button";
      key.textContent = label;
      key.setAttribute("aria-label", name);
      key.tabIndex = -1;
      key.style.cssText = "flex:1 0 auto;min-width:38px;height:32px;padding:0 8px;font:13px ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;color:#c9d1d9;background:#21262d;border:1px solid #30363d;border-radius:6px;touch-action:manipulation";
      // The focus stays where it is, so the keyboard neither opens nor closes.
      key.addEventListener("mousedown", (e) => e.preventDefault(), { signal });
      key.addEventListener("click", () => (init ? press(init) : paste()), { signal });
      bar.append(key);
    }
    // An open keyboard covers the lower half of the page, with the prompt and
    // the keys: the terminal gets as small as what is left, and moves there.
    const view = globalThis.visualViewport;
    view?.addEventListener("resize", () => {
      if (view.scale > 1.01) return; // zoomed in
      const covered = innerHeight - view.height > 100 && document.activeElement === input;
      box.style.height = covered ? `min(${full}, ${Math.max(120, Math.floor(view.height) - BAR)}px)` : full;
      if (covered) scrollBy(0, bar.getBoundingClientRect().bottom - view.offsetTop - view.height);
    }, { signal });
  };

  return {
    box,
    attach,
    // 0.602: the width of a character of the usual monospace fonts, 16: the padding
    fontSize: () => Math.min(14, Math.max(10, Math.floor(((box.clientWidth - 16) / COLUMNS / 0.602) * 2) / 2)),
  };
}

// touchScroll scrolls the terminal with one finger, and at its first and last
// line the page. xterm.js can do that itself from 6.1 on. In a full screen
// program, which has no lines to scroll to, the finger is the arrow keys.
export function touchScroll(term: Terminal, signal: AbortSignal) {
  let y = 0, rest = 0, ours: boolean | undefined; // undefined: the finger has not moved yet
  const el = term.element!;
  el.addEventListener("touchstart", (e) => {
    ours = e.touches.length === 1 ? undefined : false;
    y = e.touches[0].clientY;
    rest = 0;
  }, { signal, passive: true });
  el.addEventListener("touchmove", (e) => {
    if (ours === false) return;
    const moved = y - e.touches[0].clientY;
    if (!moved) return;
    const { type, viewportY, baseY } = term.buffer.active;
    ours ??= type === "alternate" || (moved > 0 ? viewportY < baseY : viewportY > 0);
    if (!ours) return;
    if (e.cancelable) e.preventDefault();
    y = e.touches[0].clientY;
    rest += moved / (el.querySelector(".xterm-screen")!.clientHeight / term.rows);
    const lines = Math.trunc(rest);
    rest -= lines;
    if (type !== "alternate") { term.scrollLines(lines); return; }
    const arrow = lines > 0 ? "B" : "A";
    if (lines) term.input(`\x1b${term.modes.applicationCursorKeysMode ? "O" : "["}${arrow}`.repeat(Math.abs(lines)));
  }, { signal, passive: false });
}
