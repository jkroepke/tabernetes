// One pod of the benchmarks in Node.js, without the page and without Kubernetes, in a process of its own.
//
//   VM_DIST=<vm/ of a bundle> AHEAD=1 [CPUS=n] node node.mjs <checkout of the build> <pod as JSON>
//
// The pod is one of tests.mjs, with dir: the image as test/pull.sh of vm/ keeps it. Prints {ms, cpu, memory, console}.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const [root, json] = process.argv.slice(2), pod = JSON.parse(json);
const load = (file) => import(pathToFileURL(path.join(root, "vm/test", file)));
const [{ loadImage, tabfsRoot }, { kernel: loadKernel }, { startPod, podConfig, podFiles, PATH }] =
  await Promise.all(["image.mjs", "smp.mjs", "pod.mjs"].map(load));

const image = loadImage(pod.dir), conf = image.config;
const files = podFiles(podConfig({
  args: pod.command ?? [...(conf.Entrypoint ?? []), ...(conf.Cmd ?? [])], env: conf.Env ?? [PATH], cwd: conf.WorkingDir || "/", user: conf.User,
}));
const kernel = await loadKernel(), init = fs.readFileSync(path.join(process.env.VM_DIST, "init"));
const start = performance.now(), used = process.cpuUsage();
const p = await startPod({ kernel, init, tabfs: tabfsRoot(image, files, 10 * 2 ** 30), memory: pod.memory * 2 ** 20 });
await p.go();
if (pod.http) await p.http(pod.http);
else {
  const exit = await p.wait("exit", (l) => /^(?:exit 0|error 0|halt) /.test(l), 900000);
  if (exit !== "exit 0 0") throw new Error(`${exit}; console: ${p.console().slice(-2000)}`);
}
const ms = performance.now() - start, cpu = process.cpuUsage(used);
process.stdout.write(JSON.stringify({ ms, cpu: (cpu.user + cpu.system) / 1000, memory: process.resourceUsage().maxRSS / 1024, console: p.console() }), () => process.exit(0));
