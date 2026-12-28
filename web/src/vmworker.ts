// The script of the workers that run a VM: podworker.ts is the worker, for a pod and for a node, and
// nodenet.ts is what a node has beside it. zstd comes from here, as it is an npm package.
import * as node from "../../ntab/nodenet.ts";
import { runWorker } from "../../ctab/podworker.ts";
import { unpackStream } from "./zstd.ts";

runWorker({ zstd: unpackStream, node });
