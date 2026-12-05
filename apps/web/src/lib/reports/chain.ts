import { readGrantAuthority } from "../vaultSafety";
import { getAbiItem, zeroAddress, type Address, type PublicClient } from "viem";
import { frogVaultAbi } from "@/abi";
import type { ChainConfig } from "@/config/chains";
import { scanRanges, type ActivityItem } from "@/lib/chainReads";
import { same } from "./envelopes";
import type { GrantEvidence } from "./verify";

const grantRevoked = getAbiItem({ abi: frogVaultAbi, name: "GrantRevoked" });

/** The operator and revocation evidence come from the RPC for the already factory-verified vault. */
export async function readGrantEvidence(
  client: PublicClient, config: ChainConfig, vault: Address, grantId: bigint, activity: readonly ActivityItem[], signal: AbortSignal,
): Promise<GrantEvidence | undefined> {
  const grant = await readGrantAuthority(client, vault, grantId);
  if (same(grant.operator, zeroAddress)) return undefined;
  const evidence = { chainId: config.id, vault, grantId, operator: grant.operator };
  if (!grant.revoked) return evidence;
  if (grant.invalidated) return { ...evidence, revokedAt: null };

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
    if (revokedAt !== undefined) return { ...evidence, revokedAt };
  }
  const latest = await client.getBlockNumber({ cacheTime: 0 });
  const ranges = scanRanges(latest, {
    startBlock: config.factoryDeployBlock, maxScanBlocks: config.maxScanBlocks, chunkBlocks: config.logChunkBlocks,
  });
  for (const range of ranges.reverse()) {
    signal.throwIfAborted();
    const revokedAt = await readRevocation(range.fromBlock, range.toBlock);
    if (revokedAt !== undefined) return { ...evidence, revokedAt };
  }
  return { ...evidence, revokedAt: null };
}
