import { getAbiItem, zeroAddress, type Address, type Hex, type PublicClient } from "viem";
import { aggregatorV3Abi, erc20Abi, frogVaultAbi, frogVaultFactoryAbi } from "@/abi";
import { findFeed, type ChainConfig } from "@/config/chains";
import type { TokenConfigInput } from "./vaultCalls";

export interface BlockRange {
  fromBlock: bigint;
  toBlock: bigint;
}

/**
 * Splits the scan window into eth_getLogs chunks. The window ends at `latest` and starts at the later of `startBlock`
 * and `latest - maxScanBlocks + 1`, so a refresh never issues an unbounded number of requests.
 */
export function scanRanges(latest: bigint, opts: { startBlock?: bigint; maxScanBlocks: bigint; chunkBlocks: bigint }): BlockRange[] {
  if (opts.chunkBlocks <= 0n || opts.maxScanBlocks <= 0n) throw new Error("Chunk and window sizes must be positive.");
  const windowStart = latest - opts.maxScanBlocks + 1n;
  let from = opts.startBlock !== undefined && opts.startBlock > windowStart ? opts.startBlock : windowStart;
  if (from < 0n) from = 0n;
  const ranges: BlockRange[] = [];
  for (let start = from; start <= latest; start += opts.chunkBlocks) {
    const end = start + opts.chunkBlocks - 1n;
    ranges.push({ fromBlock: start, toBlock: end > latest ? latest : end });
  }
  return ranges;
}

async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]);
    }
  });
  await Promise.all(workers);
  return results;
}

const vaultCreatedEvent = getAbiItem({ abi: frogVaultFactoryAbi, name: "VaultCreated" });

export interface ScanResult<T> {
  items: T[];
  fromBlock: bigint;
  toBlock: bigint;
}

/** Vaults created for `owner` by the configured factory within the bounded scan window. */
export async function fetchOwnedVaults(
  client: PublicClient,
  config: ChainConfig,
  owner: Address,
): Promise<ScanResult<{ vault: Address; blockNumber: bigint | null }>> {
  if (!config.factory) throw new Error(`No factory configured for ${config.name}.`);
  const factory = config.factory;
  const latest = await client.getBlockNumber({ cacheTime: 0 });
  const ranges = scanRanges(latest, {
    startBlock: config.factoryDeployBlock,
    maxScanBlocks: config.maxScanBlocks,
    chunkBlocks: config.logChunkBlocks,
  });
  const chunks = await mapLimit(ranges, 4, (r) =>
    client.getLogs({ address: factory, event: vaultCreatedEvent, args: { owner }, ...r }),
  );
  const items = chunks
    .flat()
    .filter((log) => sameAddress(log.address, factory))
    .flatMap((log) => (log.args.vault ? [{ vault: log.args.vault, blockNumber: log.blockNumber }] : []));
  return { items, fromBlock: ranges[0]?.fromBlock ?? latest, toBlock: latest };
}

// ---------------------------------------------------------------------------------------------------------------------
// Factory origin: a vault added by address gets owner actions only after the configured factory's VaultCreated log
// for it is found. A look-alike contract (same ABI, different code or deployer) has no such log.
// ---------------------------------------------------------------------------------------------------------------------

export type VaultOrigin =
  | { status: "verified"; factory: Address; createdFor?: Address; blockNumber: bigint | null; transactionHash: Hex | null }
  | { status: "unverified"; reason: string };

/** Most eth_getLogs requests one origin check may issue. Beyond that the result is "not found in the scanned range". */
export const MAX_ORIGIN_CHUNKS = 400;

export async function verifyVaultOrigin(client: PublicClient, config: ChainConfig, vault: Address): Promise<VaultOrigin> {
  const factory = config.factory;
  if (!factory) {
    return { status: "unverified", reason: `No FrogVaultFactory is configured for ${config.name}, so the vault's origin cannot be checked.` };
  }
  const code = await client.getCode({ address: vault });
  if (!code || code === "0x") return { status: "unverified", reason: "There is no contract at this address." };

  // Uncached: viem reuses a block number for a few seconds, which would leave a vault created in the last blocks
  // outside the scan and mark it unverified.
  const latest = await client.getBlockNumber({ cacheTime: 0 });
  // Scan from the factory's deploy block when it is configured; otherwise only the usual bounded window.
  const span = config.factoryDeployBlock !== undefined ? latest - config.factoryDeployBlock + 1n : config.maxScanBlocks;
  const maxScanBlocks = span > 0n ? span : 1n;
  let ranges = scanRanges(latest, { startBlock: config.factoryDeployBlock, maxScanBlocks, chunkBlocks: config.logChunkBlocks });
  if (ranges.length > MAX_ORIGIN_CHUNKS) ranges = ranges.slice(-MAX_ORIGIN_CHUNKS);
  const chunks = await mapLimit(ranges, 4, (r) =>
    client.getLogs({ address: factory, event: vaultCreatedEvent, args: { vault }, ...r }),
  );
  const match = chunks.flat().find((log) => sameAddress(log.address, factory) && log.args.vault && sameAddress(log.args.vault, vault));
  if (match?.args.owner) {
    return {
      status: "verified",
      factory,
      createdFor: match.args.owner,
      blockNumber: match.blockNumber,
      transactionHash: match.transactionHash,
    };
  }
  const from = ranges[0]?.fromBlock ?? latest;
  return {
    status: "unverified",
    reason: `No VaultCreated event from the configured factory ${factory} names this address (blocks ${from}–${latest}). It may be a look-alike contract.`,
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Activity
// ---------------------------------------------------------------------------------------------------------------------

const activityEvents = [
  getAbiItem({ abi: frogVaultAbi, name: "Executed" }),
  getAbiItem({ abi: frogVaultAbi, name: "GrantCreated" }),
  getAbiItem({ abi: frogVaultAbi, name: "GrantRateLimitSet" }),
  getAbiItem({ abi: frogVaultAbi, name: "GrantRevoked" }),
  getAbiItem({ abi: frogVaultAbi, name: "TokenSet" }),
  getAbiItem({ abi: frogVaultAbi, name: "AdapterSet" }),
  getAbiItem({ abi: frogVaultAbi, name: "Withdrawn" }),
  getAbiItem({ abi: frogVaultAbi, name: "OwnerCallExecuted" }),
] as const;

export type ActivityKind =
  | "Executed"
  | "GrantCreated"
  | "GrantRateLimitSet"
  | "GrantRevoked"
  | "TokenSet"
  | "AdapterSet"
  | "Withdrawn"
  | "OwnerCallExecuted";

/** One vault event. `args` holds the decoded event arguments exactly as emitted. */
export interface ActivityItem {
  kind: ActivityKind;
  args: Record<string, unknown>;
  blockNumber: bigint | null;
  logIndex: number | null;
  transactionHash: Hex | null;
}

/** Sorts newest first by block and log index; pending logs come first. */
export function sortActivity(items: ActivityItem[]): ActivityItem[] {
  const key = (a: ActivityItem) => (a.blockNumber ?? (1n << 255n)) * 100_000n + BigInt(a.logIndex ?? 0);
  return [...items].sort((a, b) => (key(a) === key(b) ? 0 : key(a) > key(b) ? -1 : 1));
}

/** Recent vault events (swaps, grants, rate limits, revocations, token and adapter settings, owner calls), newest first. */
export async function fetchActivity(client: PublicClient, config: ChainConfig, vault: Address): Promise<ScanResult<ActivityItem>> {
  const latest = await client.getBlockNumber({ cacheTime: 0 });
  const ranges = scanRanges(latest, {
    startBlock: config.factoryDeployBlock,
    maxScanBlocks: config.maxScanBlocks,
    chunkBlocks: config.logChunkBlocks,
  });
  const chunks = await mapLimit(ranges, 4, (r) => client.getLogs({ address: vault, events: activityEvents, ...r }));
  const items = chunks
    .flat()
    .filter((log) => sameAddress(log.address, vault))
    .map(
      (log): ActivityItem => ({
        kind: log.eventName as ActivityKind,
        args: log.args as Record<string, unknown>,
        blockNumber: log.blockNumber,
        logIndex: log.logIndex,
        transactionHash: log.transactionHash,
      }),
    );
  return { items: sortActivity(items), fromBlock: ranges[0]?.fromBlock ?? latest, toBlock: latest };
}

// ---------------------------------------------------------------------------------------------------------------------
// Vault state
// ---------------------------------------------------------------------------------------------------------------------

export interface GrantView {
  id: bigint;
  operator: Address;
  adapter: Address;
  tokenIn: Address;
  tokenOut: Address;
  maxAmountPerTrade: bigint;
  totalBudget: bigint;
  spent: bigint;
  expiry: bigint;
  revoked: boolean;
  maxExecutionsPerWindow: number;
  windowSeconds: number;
  windowStart: bigint;
  executionsInWindow: number;
  /** From executionsRemaining(grantId): executions the operator can make now. */
  remaining: bigint;
  /** From executionsRemaining(grantId): when the open window ends, or 0 when no window is open. */
  windowResetsAt: bigint;
}

export interface TokenView {
  address: Address;
  symbol: string;
  decimals: number | undefined;
  balance: bigint | undefined;
  config: TokenConfigInput;
  /** Chainlink USD estimate of the vault balance, when a feed is known and fresh. Display only. */
  usdValue?: number;
  priceUpdatedAt?: bigint;
}

export interface VaultState {
  address: Address;
  owner: Address;
  nextGrantId: bigint;
  grants: GrantView[];
  /** Grants not loaded because the vault has more than the display limit. */
  omittedGrants: bigint;
  tokens: TokenView[];
  adapters: { address: Address; enabled: boolean }[];
  nowSeconds: bigint;
}

/** Most recent grants shown per vault. Older grants can still be looked up and revoked by id. */
export const MAX_GRANTS_SHOWN = 50n;

/** Reads one grant and its rate-limit state. Returns undefined for an id the vault never issued. */
export async function fetchGrant(client: PublicClient, vault: Address, id: bigint): Promise<GrantView | undefined> {
  const contract = { address: vault, abi: frogVaultAbi } as const;
  const grant = await client.readContract({ ...contract, functionName: "getGrant", args: [id] });
  if (sameAddress(grant.operator, zeroAddress)) return undefined;
  const [remaining, windowResetsAt] = await client.readContract({ ...contract, functionName: "executionsRemaining", args: [id] });
  return { id, ...grant, remaining, windowResetsAt };
}

/** USD value of a raw token amount from a Chainlink answer. Returns undefined for non-positive prices. */
export function usdEstimate(raw: bigint, tokenDecimals: number, answer: bigint, feedDecimals: number): number | undefined {
  if (answer <= 0n) return undefined;
  // Keep 6 decimals of cents precision in integer math before converting to a float for display.
  const scaled = (raw * answer * 1_000_000n) / 10n ** BigInt(tokenDecimals + feedDecimals);
  return Number(scaled) / 1_000_000;
}

async function readUsd(
  client: PublicClient,
  feed: Address,
  maxAgeSeconds: number,
  nowSeconds: bigint,
  raw: bigint,
  tokenDecimals: number,
): Promise<{ usdValue?: number; priceUpdatedAt?: bigint }> {
  try {
    const [round, feedDecimals] = await Promise.all([
      client.readContract({ address: feed, abi: aggregatorV3Abi, functionName: "latestRoundData" }),
      client.readContract({ address: feed, abi: aggregatorV3Abi, functionName: "decimals" }),
    ]);
    const updatedAt = round[3];
    if (nowSeconds - updatedAt > BigInt(maxAgeSeconds)) return { priceUpdatedAt: updatedAt };
    return { usdValue: usdEstimate(raw, tokenDecimals, round[1], feedDecimals), priceUpdatedAt: updatedAt };
  } catch {
    return {};
  }
}

/** Reads owner, grants with rate-limit state, token settings, balances, USD estimates, and adapter flags for one vault. */
export async function fetchVaultState(
  client: PublicClient,
  config: ChainConfig,
  vault: Address,
  extraTokens: readonly Address[] = [],
): Promise<VaultState> {
  const vaultContract = { address: vault, abi: frogVaultAbi } as const;

  const [owner, nextGrantId, block] = await Promise.all([
    client.readContract({ ...vaultContract, functionName: "owner" }),
    client.readContract({ ...vaultContract, functionName: "nextGrantId" }),
    client.getBlock(),
  ]);

  const firstId = nextGrantId - 1n > MAX_GRANTS_SHOWN ? nextGrantId - MAX_GRANTS_SHOWN : 1n;
  const ids: bigint[] = [];
  for (let id = nextGrantId - 1n; id >= firstId; id--) ids.push(id);
  const grants: GrantView[] = (await Promise.all(ids.map((id) => fetchGrant(client, vault, id)))).filter(
    (g): g is GrantView => g !== undefined,
  );

  const tokenSet = new Map<string, Address>();
  for (const t of config.tokens) tokenSet.set(t.address.toLowerCase(), t.address);
  for (const t of extraTokens) tokenSet.set(t.toLowerCase(), t);
  for (const g of grants) {
    tokenSet.set(g.tokenIn.toLowerCase(), g.tokenIn);
    tokenSet.set(g.tokenOut.toLowerCase(), g.tokenOut);
  }

  const tokens = await Promise.all(
    [...tokenSet.values()].map(async (address): Promise<TokenView> => {
      const known = config.tokens.find((t) => t.address.toLowerCase() === address.toLowerCase());
      const [cfg, balance, symbol, decimals] = await Promise.all([
        client.readContract({ ...vaultContract, functionName: "getToken", args: [address] }),
        client.readContract({ address, abi: erc20Abi, functionName: "balanceOf", args: [vault] }).catch(() => undefined),
        known
          ? Promise.resolve(known.symbol)
          : client.readContract({ address, abi: erc20Abi, functionName: "symbol" }).catch(() => "?"),
        known
          ? Promise.resolve(known.decimals)
          : client.readContract({ address, abi: erc20Abi, functionName: "decimals" }).catch(() => undefined),
      ]);
      // Price with the vault's own feed when the token is oracle-checked, else the configured feed.
      const vaultFeed = cfg.allowed && !cfg.oracleCheckDisabled && !sameAddress(cfg.feed, zeroAddress) ? cfg.feed : undefined;
      const feed = vaultFeed ?? known?.feed?.address;
      const maxAge = vaultFeed ? cfg.maxStaleness : (findFeed(config, feed)?.heartbeatSeconds ?? 86_400) + 3_600;
      const price =
        feed && balance !== undefined && decimals !== undefined
          ? await readUsd(client, feed, maxAge, block.timestamp, balance, decimals)
          : {};
      return { address, symbol, decimals, balance, config: cfg, ...price };
    }),
  );

  const adapterSet = new Map<string, Address>();
  for (const a of config.adapters) adapterSet.set(a.address.toLowerCase(), a.address);
  for (const g of grants) adapterSet.set(g.adapter.toLowerCase(), g.adapter);
  const adapters = await Promise.all(
    [...adapterSet.values()].map(async (address) => ({
      address,
      enabled: await client.readContract({ ...vaultContract, functionName: "isAdapterEnabled", args: [address] }),
    })),
  );

  return {
    address: vault,
    owner,
    nextGrantId,
    grants,
    omittedGrants: firstId - 1n,
    tokens,
    adapters,
    nowSeconds: block.timestamp,
  };
}

function sameAddress(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}
