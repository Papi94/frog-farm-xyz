import { flag, rawEnv } from "./env";

/**
 * Feature flags. All default to off.
 *
 * agentProposals: reserved for agent-proposed owner transactions (design.md, "Agent-proposed transactions"). The
 * guardrails it needs (typed proposal schemas, verified-ABI decoding, simulation, expiry and nonce binding, audit log,
 * alerts) are not built yet, so the UI renders nothing for it even when the flag is on.
 *
 * farmhandReports: exposes an empty signed-reports slot. Report indexing and signature verification are separate.
 *
 * demoMode: replaces every chain read with the prototype's sample farm (src/demo/fixture.ts) so the app can be shown
 * without a wallet. Demo mode never connects a wallet, reads a chain, or signs, and every screen is labelled as demo
 * data.
 *
 * showDesignRoutes: exposes the style tile, the component workshop, and the screen index.
 */
export const features = {
  agentProposals: flag(rawEnv.featureAgentProposals),
  farmhandReports: flag(rawEnv.featureFarmhandReports),
  demoMode: flag(rawEnv.demoMode),
  showDesignRoutes: flag(rawEnv.showDesignRoutes),
} as const;
