import { isMissingVaultSelector, readGrantAuthority, readGrantInvalidated } from "../vaultSafety";
import { withRouteDeadline } from "../routeAvailability";
import { getAbiItem, zeroAddress, type Address, type PublicClient } from "viem";
import { frogVaultAbi } from "@/abi";
import type { ChainConfig } from "@/config/chains";
import { scanRanges, type ActivityItem } from "@/lib/chainReads";
import { same } from "./envelopes";
import type { GrantEvidence } from "./verify";

const grantRevoked = getAbiItem({ abi: frogVaultAbi, name: "GrantRevoked" });

/** Token cutoffs only rise. A later weakening can emit again, so a recent event hint is not a safe time bound. */
async function firstInvalidationTime(
  client: PublicClient, config: ChainConfig, vault: Address, grantId: bigint,
  tokens: readonly Address[], signal: AbortSignal,
): Promise<bigint | undefined> {
  const timeout = 8_000;
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeout)]);
  const read = async () => {
    const invalidAt = async (blockNumber: bigint) => {
      deadline.throwIfAborted();
      const readCutoff = (token: Address) => client.readContract({
        address: vault, abi: frogVaultAbi, functionName: "tokenFirstValidGrantId", args: [token], blockNumber,
      });
      try {
        const cutoffs = await Promise.all(tokens.map(readCutoff));
        return cutoffs.some((cutoff) => grantId < cutoff);
      } catch (error) {
        // Empty return data is expected only before deployment for this already-verified hardened vault.
        if (!isMissingVaultSelector(error)) throw error;
        const code = await client.getCode({ address: vault, blockNumber });
        if (code && code !== "0x") throw error;
        return false;
      }
    };
    let high = await client.getBlockNumber({ cacheTime: 0 });
    if (!await invalidAt(high)) return undefined;
    let low = (config.factoryDeployBlock ?? 0n) - 1n;
    if (low >= high || (low >= 0n && await invalidAt(low))) low = -1n;
    while (high - low > 1n) {
      const mid = low + (high - low) / 2n;
      if (await invalidAt(mid)) high = mid;
      else low = mid;
    }
    deadline.throwIfAborted();
    return (await client.getBlock({ blockNumber: high })).timestamp;
  };
  return withRouteDeadline(read().catch(() => undefined), () => undefined, timeout);
}

/** The operator and the earliest loss of authority come from RPC for the factory-verified vault. */
export async function readGrantEvidence(
  client: PublicClient, config: ChainConfig, vault: Address, grantId: bigint, activity: readonly ActivityItem[], signal: AbortSignal,
): Promise<GrantEvidence | undefined> {
  const grant = await readGrantAuthority(client, vault, grantId);
  if (same(grant.operator, zeroAddress)) return undefined;
  const evidence = { chainId: config.id, vault, grantId, operator: grant.operator };
  if (!grant.revoked) return evidence;
  // For an explicitly revoked grant, also look up invalidation: the token change might have happened first.
  const invalidated = grant.invalidated || await readGrantInvalidated(client, vault, grantId);
  const invalidatedAt = invalidated
    ? await firstInvalidationTime(client, config, vault, grantId, [grant.tokenIn, grant.tokenOut], signal)
    : undefined;
  signal.throwIfAborted();
  if (invalidated && (invalidatedAt === undefined || grant.invalidated)) {
    return { ...evidence, revokedAt: invalidatedAt ?? null };
  }
  const cutoff = (revokedAt: bigint) => invalidatedAt !== undefined && invalidatedAt < revokedAt ? invalidatedAt : revokedAt;

  const candidateBlocks = [
    ...new Set(
      activity
        .filter((event) => event.kind === "GrantRevoked" && event.args.grantId === grantId && event.blockNumber != null)
        .map((event) => event.blockNumber!),
    ),
  ];
  const readRevocation = async (fromBlock: bigint, toBlock: bigint) => {
    const [log] = await client.getLogs({ address: vault, event: grantRevoked, args: { grantId }, fromBlock, toBlock, strict: true });
    if (log) return (await client.getBlock({ blockHash: log.blockHash })).timestamp;
  };
  for (const hintBlock of candidateBlocks) {
    signal.throwIfAborted();
    const revokedAt = await readRevocation(hintBlock, hintBlock);
    if (revokedAt !== undefined) return { ...evidence, revokedAt: cutoff(revokedAt) };
  }
  const latest = await client.getBlockNumber({ cacheTime: 0 });
  const ranges = scanRanges(latest, {
    startBlock: config.factoryDeployBlock, maxScanBlocks: config.maxScanBlocks, chunkBlocks: config.logChunkBlocks,
  });
  for (const range of ranges.reverse()) {
    signal.throwIfAborted();
    const revokedAt = await readRevocation(range.fromBlock, range.toBlock);
    if (revokedAt !== undefined) return { ...evidence, revokedAt: cutoff(revokedAt) };
  }
  return { ...evidence, revokedAt: null };
}
