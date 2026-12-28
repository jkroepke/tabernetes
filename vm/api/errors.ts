import type { Errno, ErrorCode } from "./public.ts";

/**
 * An error of the runtime. code tells what happened, for programs (ErrorCode in public.ts), and
 * errno why a program did not start.
 */
export class WebtuxError extends Error {
  declare readonly code: ErrorCode;
  /**
   * With "exec-failed": "ENOENT" when the image has no such program (or no such cwd), "EACCES" when it
   * is not executable. undefined for other reasons, such as a user that the image does not have.
   */
  declare readonly errno?: Errno;

  constructor(code: ErrorCode, message: string, options?: ErrorOptions & { errno?: Errno }) {
    super(message, options);
    this.name = "WebtuxError";
    this.code = code;
    if (options?.errno) this.errno = options.errno;
  }
}

// How the messages of init (../init/init.c) end: the texts of musl, and the one of look_path.
const ERRNO: Record<string, Errno> = {
  "executable file not found in $PATH": "ENOENT", "no such file or directory": "ENOENT", "permission denied": "EACCES",
  "operation not permitted": "EPERM", "exec format error": "ENOEXEC", "not a directory": "ENOTDIR", "is a directory": "EISDIR",
  "symbolic link loop": "ELOOP", "argument list too long": "E2BIG", "out of memory": "ENOMEM",
};

/** The error of a program that init could not start. */
export function execError(message: string) {
  const end = Object.keys(ERRNO).find((text) => message.endsWith(text))!;
  return new WebtuxError("exec-failed", message, { errno: ERRNO[end] });
}

/** An error on its way between two threads: a structured clone loses the class and the code. */
export interface PackedError { code: ErrorCode | ""; errno?: Errno; message: string }
export const packError = (e: any): PackedError => ({ code: e?.code && typeof e.code === "string" ? e.code : "", errno: e?.errno, message: String(e?.message ?? e) });
export const unpackError = (e: PackedError) => (e.code ? new WebtuxError(e.code, e.message, { errno: e.errno }) : new Error(e.message));
