// ESLint for all JavaScript of the repository (mise run lint). It looks for
// bugs, not for style. Oxlint runs beside it for one rule that needs types, a
// promise that nobody awaits (.oxlintrc.json): typescript-eslint finds the same,
// but its support for TypeScript 7 is experimental, needs TypeScript 6 beside it,
// and takes 3 s longer (8.77, December 2026).
import js from "@eslint/js";
import regexp from "eslint-plugin-regexp";
import globals from "globals";

// esbuild puts these in (mise.toml).
const defines = {
  KERNEL_VERSION: "readonly",
  TABERNETES_BUILD: "readonly",
  TABERNETES_IMAGE: "readonly",
  TABERNETES_VERSION: "readonly",
  TABERNETES_WASM_SIZE: "readonly",
};

// The rules for regular expressions that find bugs; the others are about style.
const regexpBugs = Object.fromEntries(Object.entries(regexp.rules)
  .filter(([, rule]) => rule.meta.docs.category === "Possible Errors")
  .map(([name]) => [`regexp/${name}`, "error"]));

export default [
  { ignores: ["**/node_modules/", ".build/", "dist/", "web/src/wasm_exec.js"] }, // wasm_exec.js: of Go
  js.configs.recommended,
  {
    linterOptions: { reportUnusedDisableDirectives: "error" },
    plugins: { regexp },
    rules: {
      ...regexpBugs,
      // reports every /\/+$/: slow only for thousands of slashes in a row
      "regexp/no-super-linear-move": "off",
      eqeqeq: ["error", "always", { null: "ignore" }],
      "no-var": "error",
      "prefer-const": ["error", { destructuring: "all" }],
      "no-empty": ["error", { allowEmptyCatch: true }],
      "no-unused-vars": ["error", { ignoreRestSiblings: true }],
      "array-callback-return": "error",
      "no-constructor-return": "error",
      "no-eval": "error",
      "no-implied-eval": "error",
      "no-new-func": "error",
      "no-self-compare": "error",
      "no-throw-literal": "error",
      "no-unreachable-loop": "error",
      "no-unused-expressions": ["error", { allowShortCircuit: true, allowTernary: true }],
      // globals of the browser that hide a variable that was forgotten
      "no-restricted-globals": ["error", "name", "event", "status", "length", "origin", "top", "find", "stop", "open", "close", "closed", "print", "focus", "blur", "scroll", "external"],
      // ANSI escape sequences of the terminal
      "no-control-regex": "off",
      "regexp/no-control-character": "off",
    },
  },
  {
    files: ["**/*.mjs"],
    languageOptions: { globals: globals.node },
  },
  {
    // scripts of the tests that drive a browser: Node.js, and functions that run in the page
    files: ["**/*.cjs"],
    languageOptions: { sourceType: "commonjs", globals: { ...globals.node, ...globals.browser } },
  },
  {
    files: ["wasmkernel/api/*.mjs", "wasmkernel/test/browser/worker.mjs", "wasmkernel/test/browser/cpuworker.mjs", "wasmkernel/test/browser/compileworker.mjs", "wasmkernel/test/browser/api-direct.mjs", "wasmkernel/cpu/test/bench-worker.mjs", "wasmkernel/cpu/test/bench-browser.mjs", "wasmkernel/cpu/test/ops-run.mjs", "wasmkernel/cpu/test/ops.mjs"],
    languageOptions: { globals: globals.worker },
  },
  {
    // The page, its workers and what both share.
    files: ["web/**/*.js"],
    languageOptions: { globals: { ...globals.browser, ...globals.worker, ...globals.serviceworker, ...defines } },
  },
];
