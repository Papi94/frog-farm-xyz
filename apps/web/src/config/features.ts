import { flag, rawEnv } from "./env";

/** Unreleased risky or Vault v2 features stay strictly off by default until explicitly enabled. */
export const features = {
  agentProposals: flag(rawEnv.featureAgentProposals),
  rangeOrders: flag(rawEnv.featureRangeOrders),
} as const;
