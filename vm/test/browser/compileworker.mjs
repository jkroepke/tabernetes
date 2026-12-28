// The thread that compiles for the pods of worker.mjs.
import { compileFor } from "../../host/ahead.ts";

onmessage = ({ data }) => compileFor(data);
