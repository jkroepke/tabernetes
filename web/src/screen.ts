// The xterm.js terminal of the page: for the control plane (terminal.ts) and for
// the shell of a node (nodeshell.ts).
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { touchKeys, touchScroll } from "./touch.ts";

// openTerm puts a terminal into el, which it fills. signal ends the listeners on el, and
// resized (a ResizeObserver) needs a disconnect.
// Without el nobody sees the terminal, and nobody types.
export function openTerm(el: HTMLElement | null | undefined, signal: AbortSignal) {
  if (!el) return { term: new Terminal({ convertEol: true, scrollback: 0 }), resized: { disconnect() {} } };
  const touch = touchKeys(el, signal);
  // The DOM renderer draws, not the WebGL addon: that one rounds the width of a letter down to
  // whole pixels, so the text moves together (web/AGENTS.md, "Terminal output").
  const term = new Terminal({
    convertEol: true,
    cursorBlink: true,
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace',
    fontSize: touch?.fontSize() ?? 14,
    theme: { background: "#0d1117", foreground: "#c9d1d9" },
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  // URLs in the output (join, proxy, kubectl) open in a new tab on a click.
  term.loadAddon(new WebLinksAddon());
  term.open(touch?.box ?? el);
  blink(term, signal);
  touch?.attach(term);
  touchScroll(term, signal);
  fit.fit();
  // Windows and Linux copy and paste with Ctrl, which xterm.js sends to the
  // shell as ^C and ^V. Like Windows Terminal: Ctrl-C copies while text is
  // selected and cancels otherwise, Ctrl-V (and Ctrl-Shift-C/V) leave the
  // clipboard to the browser. macOS has Cmd-C and Cmd-V for that.
  if (!/Mac|iPhone|iPad/.test(navigator.platform)) {
    term.attachCustomKeyEventHandler((e) => {
      if (e.type !== "keydown" || !e.ctrlKey || e.altKey || e.metaKey) return true;
      const key = e.key.toLowerCase();
      if (key === "c" && (e.shiftKey || term.hasSelection())) {
        if (term.hasSelection()) navigator.clipboard?.writeText(term.getSelection()).catch(() => {});
        term.clearSelection();
        e.preventDefault();
        return false;
      }
      // The browser then fires a paste event, which xterm.js reads.
      return key !== "v";
    });
  }
  const resized = new ResizeObserver(() => {
    if (touch) term.options.fontSize = touch.fontSize();
    fit.fit();
  });
  resized.observe(touch?.box ?? el);
  return { term, resized };
}

// The DOM renderer of xterm.js lets the cursor blink with a CSS animation. For one that runs, the browser
// draws 60 or 120 frames per second, although this one changes twice in a second: that is more than the
// rest of an idle page takes (web/AGENTS.md, "Terminal output"). So it stands still, and a timer moves it on,
// until nothing has happened for 10 s, as in the programs of GTK: then the page draws nothing. The text
// field that xterm.js hides behind the terminal has a cursor of its own, which must not blink either.
function blink(term: Terminal, signal: AbortSignal) {
  const element = term.element!, style = document.createElement("style");
  style.textContent = `.xterm[data-blink] .xterm-cursor-blink { animation-play-state: paused !important; }
.xterm[data-blink="off"] .xterm-cursor-blink { animation-delay: -0.5s !important; }
.xterm .xterm-helper-textarea { caret-animation: manual; }`;
  element.append(style);
  const show = (on: boolean) => {
    if (element.dataset.blink !== (on ? "on" : "off")) element.dataset.blink = on ? "on" : "off";
  };
  let moved = 0, timer: ReturnType<typeof setInterval> | undefined;
  const stop = () => {
    clearInterval(timer);
    timer = undefined;
    show(true);
  };
  const start = () => {
    moved = performance.now();
    show(true);
    timer ??= setInterval(() => {
      const still = performance.now() - moved;
      if (still > 10_000 || document.hidden || !element.classList.contains("focus")) stop();
      // while somebody types, the cursor stays
      else show(element.dataset.blink === "off" || still < 400);
    }, 500);
  };
  start();
  term.onCursorMove(start);
  element.addEventListener("focusin", start, { signal });
  signal.addEventListener("abort", stop);
}
