// The node image in Docker on this machine, which must have cgroup v2, for docker.cjs and nodes.cjs.
const { spawnSync } = require("node:child_process"), fs = require("node:fs"), path = require("node:path");

const flags = fs.readFileSync(path.join(__dirname, "../web/src/join.ts"), "utf8").match(/NODE_FLAGS = "([^"]+)"/)[1].replace("--pull always", "");

function docker(...args) {
  const r = spawnSync("docker", args, { encoding: "utf8" });
  if (r.status) throw new Error(`docker ${args[0]}: ${r.stderr}`);
  // the log of the agent is on both streams, and docker run shows its download on the second one
  return args[0] === "run" ? r.stdout : r.stdout + r.stderr;
}

/** starts a node with the token of join and flags of the agent: {container, answer}, its accept line or undefined */
async function startNode(image, { token, port }, ...agent) {
  const container = docker("run", "-d", "-p", `127.0.0.1:${port}:${port}/udp`, ...flags.split(/\s+/).filter(Boolean), image, ...agent, "join", token).trim();
  for (let i = 0; i < 60; i++) {
    const answer = docker("logs", container).match(/^accept \S+/m)?.[0];
    if (answer) return { container, answer };
    await new Promise((r) => { setTimeout(r, 500); });
  }
  return { container };
}

module.exports = { docker, startNode };
