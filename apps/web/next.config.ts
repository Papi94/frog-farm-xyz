import { fileURLToPath } from "node:url";
import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // The browser and verifier tests use the shared report schemas and vectors from the repository root.
  turbopack: { root: fileURLToPath(new URL("../..", import.meta.url)) },
  reactStrictMode: true,
  poweredByHeader: false,
  // Keep `next dev` from writing an AGENTS.md into the app; repository instructions live at the root.
  agentRules: false,
};

export default nextConfig;
