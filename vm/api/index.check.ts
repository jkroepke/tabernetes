// Uses the API like a page does: tsc checks index.ts and public.ts with it (mise run lint).
import { boot, checkSupport, load, openConnection, openImageStore, WebtuxError, type Connection, type Machine } from "./index.ts";

const worker = () => new Worker(new URL("./worker-main.ts", location.href), { type: "module" });

export async function web(): Promise<string> {
  const support = checkSupport();
  if (!support.supported) throw new Error(support.missing.join());
  const modules = await load({ kernel: "/vm/vmlinux.wasm", cpu: "/vm/a64-cpu.wasm", init: "/vm/init" });
  const images = await openImageStore({ worker, registry: ({ domain }) => ({ url: `https://${domain}.example.com`, headers: { Authorization: "Bearer x" } }) });
  const [machine, image] = await Promise.all([boot({ modules, worker, warm: true, onKernelLog: console.log }), images.pull("nginx")]);
  await machine.configure({ hostname: "web", volumes: { html: { files: { "index.html": "hello", run: { data: "x", mode: 0o755 } } }, data: { store: "disk" } } });
  const c = await machine.run({ image, env: { A: "b" }, mounts: [{ volume: "html", path: "/usr/share/nginx/html", readOnly: true }] });
  c.process?.stdout.cancel();
  const conn = await machine.network.connect(80, { signal: AbortSignal.timeout(1000) });
  await conn.writable.write("GET / HTTP/1.0\r\n\r\n");
  const { code } = await (await c.exec(["true"], { tty: { rows: 24, cols: 80 } })).exited;
  if (code) await c.stop({ timeoutMs: 100 });
  return conn.readable.text();
}

// the bytes go from one machine to the other without this thread
export async function link(app: Machine, db: Machine): Promise<void> {
  await app.configure({ network: { ip: "10.0.0.3", gateway: "10.0.0.1", routes: [{ cidr: "10.0.0.0/24", async connect({ port }) {
    const { port1, port2 } = new MessageChannel();
    await db.network.connect(port, { channel: port1 });
    return port2;
  } }] } });
}

export async function count(port: MessagePort): Promise<number> {
  const c: Connection = openConnection(port);
  let n = 0;
  for await (const b of c.readable) { n += b.length; c.readable.release(b); }
  return n;
}

export const mirrors = () => openImageStore({ worker, registry: { "docker.io": "https://hub.example.com", "ghcr.io": { url: "https://ghcr.example.com", headers: { A: "b" } } } });

export const refused = (e: unknown) => e instanceof WebtuxError && e.code === "connection-refused";

// @ts-expect-error: a worker is needed
boot({ modules: await load({ kernel: "", cpu: "", init: "" }) });
// @ts-expect-error: no such error
export const wrong = (e: WebtuxError) => e.code === "refused";
