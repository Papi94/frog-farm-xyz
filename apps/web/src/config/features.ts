import { flag, rawEnv } from "./env";

/** Unreleased risky features stay off unless explicitly enabled. */
export const features = {
  agentProposals: flag(rawEnv.featureAgentProposals),
} as const;
