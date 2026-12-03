"use client";

import { features } from "@/config/features";

/**
 * Reserved slot for agent-proposed owner transactions (NEXT_PUBLIC_FEATURE_AGENT_PROPOSALS, off by default).
 *
 * Intentionally renders nothing, even with the flag on. Before anything appears here, design.md requires typed and
 * versioned proposal schemas, decoding only against verified ABIs for allowlisted targets and selectors, raw
 * target/value/calldata next to the decoded view, simulation with balance and approval diffs, expiry and chain/vault/
 * nonce binding, an audit log, and owner alerts.
 */
export function AgentProposals() {
  if (!features.agentProposals) return null;
  return null;
}
