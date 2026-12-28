// Another CPU of the pod of worker.mjs (&cpus=2 of index.html).
import { run } from "../../host/kernelworker.ts";

onmessage = ({ data }) => run(data, (m) => postMessage(m)).catch((e) => postMessage({ error: String(e?.stack ?? e) }));
