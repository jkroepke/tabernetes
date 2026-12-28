// The line between the host and the init of a pod (../init/init.c): /dev/hvc1 of the kernel
// (drivers/tty/hvc/hvc_wasm_pod.c). The host sends lines ("go ...", "start 0", "kill 0 15")
// and gets lines ("ready", "started 0", "exit 0 0", "log 1 <base64>", "fail ...").
//
// No Node.js API in here.

import type { DeviceContext, Pointer } from "./types.ts";

const IRQ_POD = 5;
const num = (x: Pointer) => (typeof x === "bigint" ? Number(x) : x >>> 0);

/**
 * @returns the device for `devices` of boot() (kernel.ts), with send(line) and sendBytes(bytes)
 */
export function podline(onLine: (line: string) => void) {
  const input: Uint8Array[] = [];
  let line = "", raise: DeviceContext["raise"] | null = null;
  const device = (ctx: DeviceContext) => {
    raise = ctx.raise;
    const { memory } = ctx;
    return {
      pod_read(ptr: Pointer, len: number) {
        let n = 0;
        const u8 = new Uint8Array(memory.buffer, num(ptr), len);
        while (n < len && input.length) {
          const chunk = input[0], take = Math.min(len - n, chunk.length);
          u8.set(chunk.subarray(0, take), n);
          n += take;
          if (take === chunk.length) input.shift(); else input[0] = chunk.subarray(take);
        }
        return n;
      },
      pod_write(ptr: Pointer, len: number) {
        const u8 = new Uint8Array(memory.buffer, num(ptr), len);
        for (let i = 0; i < len; i++) {
          const b = u8[i];
          if (b === 13) continue;
          if (b !== 10) { line += String.fromCharCode(b); continue; }
          const l = line;
          line = "";
          onLine(l);
        }
        return len;
      },
    };
  };
  /** bytes for init, as they are */
  device.sendBytes = (bytes: Uint8Array) => {
    input.push(bytes);
    raise?.(IRQ_POD);
  };
  device.send = (text: string) => device.sendBytes(new TextEncoder().encode(text + "\n"));
  return device;
}
