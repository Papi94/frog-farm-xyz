import { flag, rawEnv } from "./env";

/**
 * Feature flags. All default to off.
 *
 * agentProposals: reserved for agent-proposed owner transactions (design.md, "Agent-proposed transactions"). The
 * guardrails it needs (typed proposal schemas, verified-ABI decoding, simulation, expiry and nonce binding, audit log,
 * alerts) are not built yet, so the UI renders nothing for it even when the flag is on.
 */
export const features = {
  agentProposals: flag(rawEnv.featureAgentProposals),
} as const;
