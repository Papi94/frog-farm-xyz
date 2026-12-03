import { fileURLToPath } from "node:url";
import type { NextConfig } from "next";

// The style tile, component workshop and screen index exist only with NEXT_PUBLIC_SHOW_DESIGN_ROUTES=true. Otherwise
// they are rewritten to a path no page matches, so they answer with a real 404 status. The pages also call notFound().
const showDesignRoutes = process.env.NEXT_PUBLIC_SHOW_DESIGN_ROUTES?.trim().toLowerCase() === "true";
const DESIGN_ROUTES = ["/style", "/components", "/index"];

const nextConfig: NextConfig = {
  // The browser and verifier tests use the shared report schemas and vectors from the repository root.
  turbopack: { root: fileURLToPath(new URL("../..", import.meta.url)) },
  reactStrictMode: true,
  poweredByHeader: false,
  // Keep `next dev` from writing an AGENTS.md into the app; repository instructions live at the root.
  agentRules: false,
  async rewrites() {
    return {
      beforeFiles: showDesignRoutes
        ? []
        : DESIGN_ROUTES.map((source) => ({ source, destination: "/__design-routes-disabled" })),
      afterFiles: [],
      fallback: [],
    };
  },
};

export default nextConfig;
