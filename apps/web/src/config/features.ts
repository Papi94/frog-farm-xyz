import { flag, rawEnv } from "./env";

/** Reserved for agent-proposed owner transactions. Its component renders nothing regardless of the flag. */
export const features = {
  agentProposals: flag(rawEnv.featureAgentProposals),
} as const;
