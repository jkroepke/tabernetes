// What the benchmarks run. The list is fixed on purpose, so that results of different releases can be
// compared: add tests, but give a test that changes another name.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const script = fs.readFileSync(path.join(import.meta.dirname, "tools.sh"), "utf8");
/** programs of tools.sh, all in one pod: a line "T <name> <value> <unit>" for each number, more is better */
const run = (names, more) => ({ image: "tabernetes-bench:1", tools: names.split(" "), ...more });
/** a pod that is done when its server gave the first answer (tools.sh too) */
const started = (name, image) => ({ image, command: ["bash", "-c", script, "tools.sh", name], memory: 512 });

const nginx = "nginx:1.31.11", node = "node:26.14.0-trixie-slim", python = "python:3.14.11-slim-trixie";
const redis = "redis:8.8.6-trixie", postgres = "postgres:18.7-trixie", wordpress = "tabernetes-bench-wordpress:1";

/**
 * Each entry of a category is one pod. It runs with each build in turns, and all rounds of a build are in the same tab.
 *   image, command   the container; no command: what the image starts
 *   memory (MiB), cpus
 *   steps            several pods, one after the other, and each round is in a new browser. The test of a step is the time until the
 *                    container is done, or with http the time to the first HTTP answer at this port. In ms, less is better
 */
const tests = {
  // the raw speed of the CPU and the kernel
  synthetic: {
    coremark: run("coremark"),
    loops: run("patches rows product dot rays bodies polynomial largest requantize channels left bytes fixed patches-fz rows-fz rays-fz".replace(/\S+/g, "loop-$&")),
    // the last two are the ones that a change of how the JIT cuts loops moved most, one up and one down
    stress: run("crc16 double fft int64 longdouble matrixprod queens trig dither correlate".replace(/\S+/g, "stress-$&")),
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
    // The first one is the first pod of a visitor. The others find a kernel that the browser has compiled, but not their programs
    starts: { steps: {
      "nginx-start": { image: nginx, http: 80, memory: 256 },
      "python-start": { image: python, command: ["python3", "-c", "import http.server, ssl, sqlite3, json; print('done')"], memory: 256 },
      "node-start": { image: node, command: ["node", "-e", "require('http').createServer((q, s) => s.end('hello')).listen(80)"], http: 80, memory: 256 },
      // Hello.class comes with the image of the benchmarks (bench/image), and the shell writes it
      "java-start": { image: "eclipse-temurin:21.0.13_9-jre-noble", command: ["sh", "-c", 'echo "$0" | base64 -d > /tmp/Hello.class; exec java -cp /tmp Hello', "HELLO"], memory: 1024 },
      "redis-start": started("start-redis", redis),
      "postgres-start": started("start-postgres", postgres),
      "wordpress-start": started("start-wordpress", wordpress),
    } },
    nginx: run("nginx-requests", { image: nginx }),
    python: run("python-compile", { image: python }),
    node: run("node-requests", { image: node }),
    redis: run("redis", { image: redis }),
    postgres: run("postgres", { image: postgres }),
    wordpress: run("wordpress-pages", { image: wordpress }),
  },
};

export const categories = Object.keys(tests);

/**
 * @param {string[]} [only] categories, pods, or tools: then their pods run without the other ones. A step runs with all steps before it
 *   and after it, or it would be another test
 * @param {string} hello Hello.class in Base64
 */
export function select(only, hello) {
  const parts = (p) => p.tools ?? Object.keys(p.steps);
  const known = Object.entries(tests).flatMap(([c, pods]) => [c, ...Object.entries(pods).flatMap(([name, p]) => [name, ...parts(p)])]);
  const wrong = only?.find((t) => !known.includes(t));
  if (wrong !== undefined) throw new Error(`--only ${wrong}: take ${[...new Set(known)].join(", ")}`);
  const chosen = {};
  for (const [category, pods] of Object.entries(tests)) {
    for (const [name, p] of Object.entries(pods)) {
      const all = !only || only.includes(category) || only.includes(name), names = parts(p).filter((t) => all || only.includes(t));
      if (!names.length) continue;
      chosen[name] = p.steps
        ? { category, steps: Object.fromEntries(Object.entries(p.steps).map(([n, s]) => [n, { ...s, command: s.command?.map((a) => (a === "HELLO" ? hello : a)) }])) }
        : { category, memory: 1024, ...p, tools: names, command: ["bash", "-c", script, "tools.sh", ...names] };
    }
  }
  return chosen;
}

/** changes when the way changes in which run.mjs measures */
const METHOD = 2;

/** what a pod is: results with the same key can be compared; of: more that belongs to it */
export const key = (pod, of) => crypto.createHash("sha256").update(JSON.stringify([METHOD, pod, of])).digest("hex").slice(0, 16);
