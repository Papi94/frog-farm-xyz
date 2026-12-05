import { getAbiItem, keccak256, type Address, type Hex, type PublicClient } from "viem";
import { frogVaultAbi } from "@/abi";
import type { ChainConfig } from "@/config/chains";
import adaptersSchema from "../../../../schemas/indexer/adapters.v1.schema.json";
import { inSignedManifest } from "./adapterChecks";
import { assertVaultScope, checkedResponse } from "./indexer/client";
import type { AdaptersPage } from "./indexer/generated";
import { scanLogRanges, scanRanges } from "./chainReads";
import { same } from "./reports/envelopes";

const adapterSetEvent = getAbiItem({ abi: frogVaultAbi, name: "AdapterSet" });

/** Advisory codehash watch from the indexer's adapters view. The browser re-reads enabled state and code itself. */
export type AdapterWatchStatus = AdaptersPage["items"][number]["status"];
export interface IndexedAdapter {
  adapter: Address;
  enabled: boolean;
  codehash?: Hex;
  observedCodehash?: Hex | null;
  status?: AdapterWatchStatus;
}

export interface EnabledAdapter {
  address: Address;
  /** keccak256 of the code read now, or undefined when the address has no code. */
  liveCodehash?: Hex;
  /** Codehash the indexer recorded when the adapter was enabled, when it reports one. */
  recordedCodehash?: Hex;
  /** Only set from the indexer flag. Omitted when the indexer does not report it. */
  watch?: AdapterWatchStatus;
  inManifest: boolean;
  configured: boolean;
  lastSet?: { blockNumber: bigint; transactionHash: Hex };
}

export interface EnabledAdaptersResult {
  adapters: EnabledAdapter[];
  /** True when the AdapterSet scan could not cover the whole vault history and the indexer did not fill the gap. */
  partial: boolean;
}

/**
 * Adapters that are on for this vault right now. Candidates come from AdapterSet logs, the chain config, the vault's
 * grants and the indexer; every candidate is confirmed with isAdapterEnabled on-chain, so the indexer can only add
 * a candidate, never mark one enabled.
 */
export async function readEnabledAdapters(
  client: PublicClient,
  config: ChainConfig,
  vault: Address,
  options: { originBlock?: bigint | null; grantAdapters?: readonly Address[]; indexed?: readonly IndexedAdapter[] } = {},
): Promise<EnabledAdaptersResult> {
  const latest = await client.getBlockNumber({ cacheTime: 0 });
  const startBlock = options.originBlock ?? config.factoryDeployBlock;
  const ranges = scanRanges(latest, { startBlock, maxScanBlocks: config.maxScanBlocks, chunkBlocks: config.logChunkBlocks });
  const covered = startBlock !== undefined && ranges.length > 0 && ranges[0]!.fromBlock <= startBlock;
  let partial = !covered;
  const logs = await scanLogRanges(ranges, (range) =>
    client.getLogs({ address: vault, event: adapterSetEvent, ...range, strict: true }),
  ).catch(() => {
    partial = true;
    return [];
  });

  const candidates = new Map<string, { address: Address; lastSet?: EnabledAdapter["lastSet"] }>();
  const add = (address: Address) => {
    const key = address.toLowerCase();
    if (!candidates.has(key)) candidates.set(key, { address: key as Address });
    return candidates.get(key)!;
  };
  for (const log of logs) {
    if (log.removed || !same(log.address, vault) || !log.args.adapter) continue;
    const entry = add(log.args.adapter);
    if (log.blockNumber !== null && log.transactionHash !== null &&
        (!entry.lastSet || log.blockNumber >= entry.lastSet.blockNumber)) {
      entry.lastSet = { blockNumber: log.blockNumber, transactionHash: log.transactionHash };
    }
  }
  for (const adapter of config.adapters) add(adapter.address);
  for (const adapter of options.grantAdapters ?? []) add(adapter);
  for (const item of options.indexed ?? []) add(item.adapter);
  if (options.indexed !== undefined) partial = false;

  const items = await Promise.all([...candidates.values()].map(async (candidate) => {
    const enabled = await client.readContract({
      address: vault, abi: frogVaultAbi, functionName: "isAdapterEnabled", args: [candidate.address], blockNumber: latest,
    });
    if (!enabled) return undefined;
    const code = await client.getCode({ address: candidate.address, blockNumber: latest });
    const indexed = options.indexed?.find((item) => same(item.adapter, candidate.address));
    const result: EnabledAdapter = {
      address: candidate.address,
      liveCodehash: code && code !== "0x" ? keccak256(code) : undefined,
      recordedCodehash: indexed?.codehash,
      watch: indexed?.status,
      inManifest: inSignedManifest(config.id, candidate.address),
      configured: config.adapters.some((a) => same(a.address, candidate.address)),
      lastSet: candidate.lastSet,
    };
    return result;
  }));
  return { adapters: items.filter((item): item is EnabledAdapter => item !== undefined), partial };
}

/** Validates the indexer's adapters view (schemas/indexer/adapters.v1) for this chain and vault. */
export function parseIndexedAdapters(value: unknown, scope: { chainId: number; vault: Address }): IndexedAdapter[] {
  const page = checkedResponse<AdaptersPage>(adaptersSchema, value);
  assertVaultScope(page, scope);
  return page.items.map((item) => ({
    adapter: item.adapter.toLowerCase() as Address,
    enabled: true,
    codehash: item.codehash ?? undefined,
    observedCodehash: item.observedCodehash,
    status: item.status,
  }));
}
