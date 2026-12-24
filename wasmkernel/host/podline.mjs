// The line between the host and the init of a pod (vm/init/init.c): /dev/hvc1 of the wasm
// kernel (drivers/tty/hvc/hvc_wasm_pod.c), what ttyS1 is in the pod VM of v86. The host
// sends lines ("go ...", "start 0", "kill 0 15") and gets lines ("ready", "started 0",
// "exit 0 0", "log 1 <base64>", "fail ...").
//
// No Node.js API in here.

const IRQ_POD = 5;
const num = (x) => (typeof x === "bigint" ? Number(x) : x >>> 0);

/**
 * @param {(line: string) => void} onLine
 * @returns the device for `devices` of boot() (kernel.mjs), with send(line) and sendBytes(bytes)
 */
export function podline(onLine) {
  const input = [];
  let line = "", raise = null;
  const device = (ctx) => {
    raise = ctx.raise;
    const { memory } = ctx;
    return {
      pod_read(ptr, len) {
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
      pod_write(ptr, len) {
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
  device.sendBytes = (bytes) => {
    input.push(bytes);
    raise?.(IRQ_POD);
  };
  device.send = (text) => device.sendBytes(new TextEncoder().encode(text + "\n"));
  return device;
}
