// setTimeout of node:timers/promises: an informer waits with it before it connects again.
export const setTimeout = (ms, value) => new Promise((resolve) => { globalThis.setTimeout(resolve, ms, value); });
