// The script of the workers that run a VM: podworker.js is the worker, for a pod and for a node, and
// nodenet.js is what a node has beside it. zstd comes from here, as it is an npm package.
import * as node from "../../ntab/nodenet.js";
import { runWorker } from "../../ctab/podworker.js";
import { unpackStream } from "./zstd.ts";

runWorker({ zstd: unpackStream, node });
