// What the benchmarks run. The list is fixed on purpose, so that results of different releases can be
// compared: add tests, but give a test that changes another name.
import fs from "node:fs";
import path from "node:path";

const tools = fs.readFileSync(path.join(import.meta.dirname, "tools.sh"), "utf8");
/** programs of tools.sh, all in one pod: a line "T <name> <value> <unit>" for each number, more is better */
const run = (...names) => ({ image: "tabernetes-bench:1", tools: names });

/**
 * Each entry is one pod. A pod runs alone in a new browser (or Node.js process), with each build in turns.
 *   image, command   the container; no command: what the image starts
 *   http             the test is the time to the first HTTP answer at this port. Without it and without lines
 *                    of tools.sh, it is the time until the container is done. In ms, less is better
 *   memory (MiB), cpus
 *   more             that many times the rounds: a start is short, and its time varies more
 */
const pods = {
  "start-nginx": { image: "nginx:1.31.11", http: 80, more: 2 },
  "start-python": { image: "python:3.14.11-slim-trixie", command: ["python3", "-c", "import http.server, ssl, sqlite3, json; print('done')"], more: 2 },
  // Hello.class comes with the image of the benchmarks (bench/image), and the shell writes it
  "start-java": { image: "eclipse-temurin:21.0.13_9-jre-noble", command: ["sh", "-c", 'echo "$0" | base64 -d > /tmp/Hello.class; exec java -cp /tmp Hello', "HELLO"], memory: 1024, more: 2 },
  crypto: run("hash", "sign"),
  compression: run("zstd", "lz4", "7zip"),
  programs: run("coremark", "sysbench", "luajit", "sqlite", "python", "redis"),
  numbers: run(..."bitops crc16 double explog fft float int64 longdouble matrixprod prime queens rgb sieve trig".split(" ").map((m) => `stress-${m}`)),
  kernel: run("processes", "pipe"),
  cores: { ...run("cores"), cpus: 4 },
};

/**
 * @param {string[]} [only] names of pods, or of tools: then their pods run without the other ones
 * @param {string} hello Hello.class in Base64
 */
export function select(only, hello) {
  const known = Object.entries(pods).flatMap(([name, p]) => [name, ...(p.tools ?? [])]);
  const wrong = only?.find((t) => !known.includes(t));
  if (wrong !== undefined) throw new Error(`--only ${wrong}: take ${known.join(", ")}`);
  const chosen = {};
  for (const [name, p] of Object.entries(pods)) {
    const names = only && !only.includes(name) ? p.tools?.filter((t) => only.includes(t)) ?? [] : p.tools;
    if (names?.length === 0 || only && !only.includes(name) && !names) continue;
    chosen[name] = { memory: p.tools ? 1024 : 256, ...p, command: names ? ["bash", "-c", tools, "tools.sh", ...names] : p.command?.map((a) => (a === "HELLO" ? hello : a)) };
  }
  return chosen;
}
