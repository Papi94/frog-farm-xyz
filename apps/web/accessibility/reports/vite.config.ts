import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

/** Builds the test-only page that mounts the real ActivityList. See ../farmhand-reports.py. */
export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  base: "./",
  publicDir: fileURLToPath(new URL("../../public", import.meta.url)),
  logLevel: "error",
  resolve: { alias: { "@": fileURLToPath(new URL("../../src", import.meta.url)) } },
  // Next inlines NEXT_PUBLIC_* at build time. Leave them unset so the page uses the checked-in chain defaults.
  define: { "process.env.NODE_ENV": JSON.stringify("production"), "process.env": "{}" },
  oxc: { jsx: { runtime: "automatic" } },
  build: {
    emptyOutDir: true,
    chunkSizeWarningLimit: 4096,
    rolldownOptions: {
      // Next's client modules carry "use client", which means nothing in this plain bundle.
      onwarn(warning, warn) {
        if (warning.code !== "MODULE_LEVEL_DIRECTIVE") warn(warning);
      },
    },
  },
});
