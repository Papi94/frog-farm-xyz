import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  // Keep `next dev` from writing an AGENTS.md into the app; repository instructions live at the root.
  agentRules: false,
};

export default nextConfig;
