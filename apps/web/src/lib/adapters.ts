import type { AdapterInfo, ChainConfig } from "@/config/chains";
import { features } from "@/config/features";
import { DEMO_V3_ADAPTER } from "@/demo/fixture";

/** All adapters the UI knows on this chain: configured deployments, plus the demo adapter in demo mode. */
export function knownAdapters(config: ChainConfig): AdapterInfo[] {
  if (!features.demoMode || config.id !== 8453) return config.adapters;
  return [
    { address: DEMO_V3_ADAPTER, label: "Uniswap v3 adapter (demo address)", kind: "uniswap-v3", routeEncoding: "uniswap-v3-path" },
    ...config.adapters,
  ];
}

export function adapterInfo(config: ChainConfig, address: string): AdapterInfo | undefined {
  return knownAdapters(config).find((a) => a.address.toLowerCase() === address.toLowerCase());
}

export function adapterLabel(config: ChainConfig, address: string): string {
  return adapterInfo(config, address)?.label ?? "Adapter not in this chain's config";
}
