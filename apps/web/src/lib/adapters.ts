import type { AdapterInfo, ChainConfig } from "@/config/chains";
import manifest from "../../public/agents/v1/manifest.json";
/** Configured adapter deployments for the selected chain. */
export function knownAdapters(config: ChainConfig): AdapterInfo[] {
  return config.adapters;
}

export function adapterInfo(config: ChainConfig, address: string): AdapterInfo | undefined {
  return knownAdapters(config).find((a) => a.address.toLowerCase() === address.toLowerCase());
}

/** Neutral label for an adapter Frog Farm does not list on this chain, however it was turned on. */
export const UNLISTED_ADAPTER_LABEL = "Unlisted adapter · not reviewed by Frog Farm";
export const GUARDED_ADAPTER_LABEL = "Guarded Uniswap v3 adapter";

/** The signed manifest's name for an adapter it lists on this chain, if any. */
function manifestAdapterName(chainId: number, address: string): string | undefined {
  const chain = manifest.chains[String(chainId) as keyof typeof manifest.chains];
  if (!chain || !("adapters" in chain)) return undefined;
  return chain.adapters.find((item) => item.address.toLowerCase() === address.toLowerCase())?.name;
}

/**
 * Display label for an adapter. Known deployments resolve first: the chain's configured adapters, then its configured
 * guarded adapters, then the signed manifest. Only an adapter none of them list gets the neutral unlisted label.
 */
export function adapterLabel(config: ChainConfig, address: string): string {
  const lower = address.toLowerCase();
  return adapterInfo(config, address)?.label ??
    (config.guardedAdapters.some((guarded) => guarded.address.toLowerCase() === lower) ? GUARDED_ADAPTER_LABEL : undefined) ??
    manifestAdapterName(config.id, address) ??
    UNLISTED_ADAPTER_LABEL;
}
