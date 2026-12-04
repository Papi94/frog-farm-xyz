import type { AdapterInfo, ChainConfig } from "@/config/chains";
/** Configured adapter deployments for the selected chain. */
export function knownAdapters(config: ChainConfig): AdapterInfo[] {
  return config.adapters;
}

export function adapterInfo(config: ChainConfig, address: string): AdapterInfo | undefined {
  return knownAdapters(config).find((a) => a.address.toLowerCase() === address.toLowerCase());
}

export function adapterLabel(config: ChainConfig, address: string): string {
  return adapterInfo(config, address)?.label ?? "Adapter not in this chain's config";
}
