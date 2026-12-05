import type { Address } from "viem";
import { useReadContracts } from "wagmi";
import type { ChainConfig } from "@/config/chains";

const ORACLE_SWAP_SPREAD_ABI = [
  { type: "function", name: "spreadBps", stateMutability: "view", inputs: [], outputs: [{ type: "uint16" }] },
] as const;

/**
 * Reads each demo OracleSwapAdapter's on-chain spread, in bps, for the chain. The demo venue fills from its own
 * inventory at the Chainlink price less this spread, so copy about it states the live number, never a constant.
 */
export function useDemoVenueSpreads(config: Pick<ChainConfig, "id" | "adapters">): (adapter: Address) => number | undefined {
  const adapters = config.adapters.filter((adapter) => adapter.kind === "oracle-swap");
  const reads = useReadContracts({
    contracts: adapters.map((adapter) => ({
      address: adapter.address,
      abi: ORACLE_SWAP_SPREAD_ABI,
      functionName: "spreadBps",
      chainId: config.id,
    })),
    query: { enabled: adapters.length > 0 },
  });
  return (adapter) => {
    const index = adapters.findIndex((entry) => entry.address.toLowerCase() === adapter.toLowerCase());
    const read = index >= 0 ? reads.data?.[index] : undefined;
    return read?.status === "success" ? Number(read.result) : undefined;
  };
}

/** "the Chainlink price less 50 bps", or "the Chainlink price less its set spread" before the read lands. */
export function demoVenuePrice(spreadBps: number | undefined): string {
  return spreadBps === undefined ? "the Chainlink price less its set spread" : `the Chainlink price less ${spreadBps} bps`;
}

/** The demo swap venue in one line for a permission card. */
export function demoVenueNote(spreadBps: number | undefined): string {
  return `Demo venue. Fills from our inventory at ${demoVenuePrice(spreadBps)}. Not a DEX.`;
}
