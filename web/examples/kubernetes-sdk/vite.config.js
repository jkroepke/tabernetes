// The same page with Vite 8: npm install -D vite && npx tabernetes-assets public/tabernetes && npx vite
import { defineConfig } from "vite";
import { alias, inject } from "./node/bundler.mjs";

const rolldownOptions = { transform: { inject } };

export default defineConfig({
  resolve: { alias },
  optimizeDeps: { rolldownOptions }, // vite dev
  build: { rolldownOptions, target: "es2022" }, // vite build
});
