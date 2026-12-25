// What the streams of api.cjs cost without the way to the page: the same programs, with the
// machine used in its own worker (api/machine.mjs).
import { Machine } from "../../api/machine.mjs";
import { openData, openIndex } from "../../api/layers.mjs";

self.onmessage = async ({ data: { modules, image, out, input } }) => {
  const layers = await Promise.all(image.layers.map(async (l) => ({ blob: await openData(l.data), index: await openIndex(l.index, (await l.data.getFile()).size) })));
  const m = await new Machine({ modules }).boot();
  m.configure({ hostname: "direct" });
  const c = m.create({ image: { config: image.config, layers }, args: ["sleep", "1000"] });
  await c.start();
  let got = 0;
  const p = await c.exec(out ? ["dd", "if=/dev/zero", "bs=64k", `count=${out / 65536}`] : ["sh", "-c", "cat > /dev/null"], { stdin: !out });
  p.listen((_, chunk) => { got += chunk.length; });
  const s = performance.now();
  const chunk = new Uint8Array(256 << 10);
  for (let i = 0; i < input; i += chunk.length) await p.write(chunk);
  if (!out) await p.end();
  await p.exited;
  self.postMessage({ ms: performance.now() - s, got });
};
