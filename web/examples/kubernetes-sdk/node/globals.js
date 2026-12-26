// The globals of Node.js that the client uses.
export { Buffer } from "buffer";

export const process = { env: {}, nextTick: (fn, ...args) => queueMicrotask(() => fn(...args)) };

// setTimeout of Node.js returns an object, and Watch calls its unref. clearTimeout of
// the browser takes the object as the number.
const { setTimeout: start } = globalThis;
function setTimeoutOfNode(...args) {
  const id = start(...args);
  return { unref() { return this; }, [Symbol.toPrimitive]: () => id };
}
export { setTimeoutOfNode as setTimeout };
