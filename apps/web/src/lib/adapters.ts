import type { AdapterInfo, ChainConfig } from "@/config/chains";
/** Configured adapter deployments for the selected chain. */
export function knownAdapters(config: ChainConfig): AdapterInfo[] {
  return config.adapters;
}

export function adapterInfo(config: ChainConfig, address: string): AdapterInfo | undefined {
  return knownAdapters(config).find((a) => a.address.toLowerCase() === address.toLowerCase());
}

/**
 * Label for an adapter outside the chain's config: on a vault, one the owner turned on from an agent-built adapter
 * request. Frog Farm has not reviewed it; the Adapters page shows its live checks and can disable it.
 */
export const UNLISTED_ADAPTER_LABEL = "Added by your agent · not reviewed by Frog Farm";

export function adapterLabel(config: ChainConfig, address: string): string {
  return adapterInfo(config, address)?.label ?? UNLISTED_ADAPTER_LABEL;
}
