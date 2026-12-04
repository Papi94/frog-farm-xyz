import { fileURLToPath } from "node:url";
import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Build as a fully static site (`out/`) for Cloudflare Pages (free tier); no Node server in production.
  output: "export",
  // Emit `<route>/index.html` per route so hard refreshes and deep links work on any static host.
  trailingSlash: true,
  // Art assets are pre-sized static WebPs; keep images unoptimized for static export.
  images: { unoptimized: true },
  // The browser and verifier tests use the shared report schemas and vectors from the repository root.
  turbopack: { root: fileURLToPath(new URL("../..", import.meta.url)) },
  reactStrictMode: true,
  poweredByHeader: false,
  // Keep `next dev` from writing an AGENTS.md into the app; repository instructions live at the root.
  agentRules: false,
};

export default nextConfig;
