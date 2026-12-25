// ESLint for all JavaScript of the repository (mise run lint). It looks for
// bugs, not for style.
import js from "@eslint/js";
import globals from "globals";

// esbuild puts these in (mise.toml).
const defines = {
  KERNEL_VERSION: "readonly",
  TABERNETES_BUILD: "readonly",
  TABERNETES_IMAGE: "readonly",
  TABERNETES_VERSION: "readonly",
  TABERNETES_WASM_SIZE: "readonly",
};

export default [
  { ignores: ["**/node_modules/", ".build/", "dist/", "web/src/wasm_exec.js"] }, // wasm_exec.js: of Go
  js.configs.recommended,
  {
    linterOptions: { reportUnusedDisableDirectives: "error" },
    rules: {
      eqeqeq: ["error", "always", { null: "ignore" }],
      "no-var": "error",
      "prefer-const": ["error", { destructuring: "all" }],
      "no-empty": ["error", { allowEmptyCatch: true }],
      "no-unused-vars": ["error", { ignoreRestSiblings: true }],
      // ANSI escape sequences of the terminal
      "no-control-regex": "off",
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
    files: ["wasmkernel/api/*.mjs", "wasmkernel/test/browser/worker.mjs", "wasmkernel/test/browser/api-direct.mjs", "wasmkernel/cpu/test/bench-worker.mjs", "wasmkernel/cpu/test/bench-browser.mjs"],
    languageOptions: { globals: globals.worker },
  },
  {
    // The page, its workers and what both share.
    files: ["web/**/*.js"],
    languageOptions: { globals: { ...globals.browser, ...globals.worker, ...globals.serviceworker, ...defines } },
  },
];
