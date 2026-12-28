// What the benchmarks run. The list is fixed on purpose, so that results of different releases can be
// compared: add tests, but give a test that changes another name.
import fs from "node:fs";
import path from "node:path";

const script = fs.readFileSync(path.join(import.meta.dirname, "tools.sh"), "utf8");
/** programs of tools.sh, all in one pod: a line "T <name> <value> <unit>" for each number, more is better */
const run = (names, more) => ({ image: "tabernetes-bench:1", tools: names.split(" "), ...more });
/** a pod that is done when its server gave the first answer (tools.sh too) */
const started = (name, image, more) => ({ image, command: ["bash", "-c", script, "tools.sh", name], more: 2, ...more });

const nginx = "nginx:1.31.11", node = "node:26.14.0-trixie-slim", python = "python:3.14.11-slim-trixie";
const redis = "redis:8.8.6-trixie", postgres = "postgres:18.7-trixie", wordpress = "tabernetes-bench-wordpress:1";

/**
 * Each entry of a category is one pod. A pod runs alone in a new browser (or Node.js process), with each build in turns.
 *   image, command   the container; no command: what the image starts
 *   http             the test is the time to the first HTTP answer at this port. Without it and without tools,
 *                    it is the time until the container is done. In ms, less is better
 *   memory (MiB), cpus
 *   more             that many times the rounds: a start is short, and its time varies more
 */
const tests = {
  // the raw speed of the CPU and the kernel
  synthetic: {
    coremark: run("coremark"),
    loops: run("patches rows product dot rays bodies polynomial largest requantize channels left bytes fixed patches-fz rows-fz rays-fz".replace(/\S+/g, "loop-$&")),
    stress: run("bitops crc16 double explog fft float int64 longdouble matrixprod prime queens rgb sieve trig".replace(/\S+/g, "stress-$&")),
    kernel: run("processes pipe"),
    cores: run("cores-matrixprod", { cpus: 4 }),
  },
  // programs that measure themselves, or a job for a program
  applications: {
    sysbench: run("sysbench"),
    openssl: run("hash sign"),
    compression: run("zstd lz4 7zip"),
    languages: run("luajit python-loops"),
    sqlite: run("sqlite"),
  },
  // unmodified images from Docker Hub, as people run them: how long they need to start, and what they do then
  "real world": {
    "nginx-start": { image: nginx, http: 80, more: 2 },
    nginx: run("nginx-requests", { image: nginx }),
    "python-start": { image: python, command: ["python3", "-c", "import http.server, ssl, sqlite3, json; print('done')"], more: 2 },
    python: run("python-compile", { image: python }),
    "node-start": { image: node, command: ["node", "-e", "require('http').createServer((q, s) => s.end('hello')).listen(80)"], http: 80, more: 2 },
    node: run("node-requests", { image: node }),
    // Hello.class comes with the image of the benchmarks (bench/image), and the shell writes it
    "java-start": { image: "eclipse-temurin:21.0.13_9-jre-noble", command: ["sh", "-c", 'echo "$0" | base64 -d > /tmp/Hello.class; exec java -cp /tmp Hello', "HELLO"], memory: 1024, more: 2 },
    "redis-start": started("start-redis", redis),
    redis: run("redis", { image: redis }),
    "postgres-start": started("start-postgres", postgres, { memory: 512 }),
    postgres: run("postgres", { image: postgres }),
    "wordpress-start": started("start-wordpress", wordpress, { memory: 512 }),
    wordpress: run("wordpress-pages", { image: wordpress }),
  },
};

export const categories = Object.keys(tests);

/**
 * @param {string[]} [only] categories, pods, or tools: then their pods run without the other ones
 * @param {string} hello Hello.class in Base64
 */
export function select(only, hello) {
  const known = Object.entries(tests).flatMap(([c, pods]) => [c, ...Object.entries(pods).flatMap(([name, p]) => [name, ...(p.tools ?? [])])]);
  const wrong = only?.find((t) => !known.includes(t));
  if (wrong !== undefined) throw new Error(`--only ${wrong}: take ${[...new Set(known)].join(", ")}`);
  const chosen = {};
  for (const [category, pods] of Object.entries(tests)) {
    for (const [name, p] of Object.entries(pods)) {
      const all = !only || only.includes(category) || only.includes(name);
      const names = all ? p.tools : p.tools?.filter((t) => only.includes(t)) ?? [];
      if (!all && !names.length) continue;
      chosen[name] = { category, memory: p.tools ? 1024 : 256, ...p, command: names ? ["bash", "-c", script, "tools.sh", ...names] : p.command?.map((a) => (a === "HELLO" ? hello : a)) };
    }
  }
  return chosen;
}
