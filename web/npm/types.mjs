// node web/npm/types.mjs [<file>]: makes the types of the npm package, index.d.ts, from the code: the
// functions of web/src/lib.ts and all of web/src/public.ts, with their documentation.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const web = fileURLToPath(new URL("..", import.meta.url));
const out = mkdtempSync(join(tmpdir(), "tabernetes-types-"));
try {
  execFileSync(process.execPath, [join(web, "node_modules/typescript/bin/tsc"), "-p", web, "--noEmit", "false",
    // tsc -p web checks the code. With another rootDir, tsc writes what is above it beside the sources
    "--noCheck", "--allowJs", "false", "--rootDir", join(web, ".."),
    "--declaration", "--emitDeclarationOnly", "--stripInternal", "--outDir", out], { stdio: "inherit" });
  // Without the comment of the file and the imports: all is in one file here.
  const read = (name) => readFileSync(join(out, `web/src/${name}.d.ts`), "utf8")
    .replace(/^(\/\/.*\n)+/, "")
    .replace(/^(import|export type \*) .*;\n/gm, "");
  const types = `// Types of the API of tabernetes, made from web/src/lib.ts and public.ts (web/npm/types.mjs).
// The API is experimental: it may change in a minor release.
${read("lib")}${read("public")}`;
  const other = /^.*(\bimport\("|from ").*$/m.exec(types);
  if (other) throw new Error(`index.d.ts must not need another file: ${other[0]}`);
  writeFileSync(process.argv[2] ?? join(web, "npm/index.d.ts"), types);
} finally {
  rmSync(out, { recursive: true });
}
