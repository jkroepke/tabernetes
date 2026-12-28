// noVNC has no types of its own: what vnc.ts uses of it.
declare module "@novnc/novnc" {
  export default class RFB extends EventTarget {
    constructor(target: HTMLElement, channel: object, options?: { credentials?: { password: string } });
    scaleViewport: boolean;
    background: string;
    focus(): void;
    disconnect(): void;
    sendCredentials(credentials: { password: string }): void;
    addEventListener(type: string, listener: (e: CustomEvent) => void): void;
  }
}

// Of Go, not in Git: mise run wasm-exec puts it here. It sets globalThis.Go (globals.d.ts).
declare module "*/wasm_exec.js";
