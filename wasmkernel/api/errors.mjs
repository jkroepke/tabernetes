/** An error of the runtime. code tells what happened, for programs (index.d.mts lists them). */
export class WebtuxError extends Error {
  constructor(code, message, options) {
    super(message, options);
    this.name = "WebtuxError";
    this.code = code;
  }
}

// An error on its way between two threads: a structured clone loses the class and the code.
export const packError = (e) => ({ code: e?.code && typeof e.code === "string" ? e.code : "", message: String(e?.message ?? e) });
export const unpackError = (e) => (e.code ? new WebtuxError(e.code, e.message) : new Error(e.message));
