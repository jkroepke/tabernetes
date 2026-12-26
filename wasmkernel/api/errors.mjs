/**
 * An error of the runtime. code tells what happened, for programs (index.d.mts lists them), and
 * errno why a program did not start.
 */
export class WebtuxError extends Error {
  constructor(code, message, options) {
    super(message, options);
    this.name = "WebtuxError";
    this.code = code;
    if (options?.errno) this.errno = options.errno;
  }
}

// How the messages of init (../init/init.c) end: the texts of musl, and the one of look_path.
const ERRNO = {
  "executable file not found in $PATH": "ENOENT", "no such file or directory": "ENOENT", "permission denied": "EACCES",
  "operation not permitted": "EPERM", "exec format error": "ENOEXEC", "not a directory": "ENOTDIR", "is a directory": "EISDIR",
  "symbolic link loop": "ELOOP", "argument list too long": "E2BIG", "out of memory": "ENOMEM",
};

/** The error of a program that init could not start. */
export function execError(message) {
  const end = Object.keys(ERRNO).find((text) => message.endsWith(text));
  return new WebtuxError("exec-failed", message, { errno: ERRNO[end] });
}

// An error on its way between two threads: a structured clone loses the class and the code.
export const packError = (e) => ({ code: e?.code && typeof e.code === "string" ? e.code : "", errno: e?.errno, message: String(e?.message ?? e) });
export const unpackError = (e) => (e.code ? new WebtuxError(e.code, e.message, { errno: e.errno }) : new Error(e.message));
