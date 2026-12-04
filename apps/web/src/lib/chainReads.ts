import { BaseError, getAbiItem, parseAbiItem, zeroAddress, type Address, type Hex, type PublicClient } from "viem";
import { aggregatorV3Abi, erc20Abi, frogVaultAbi, frogVaultFactoryAbi } from "@/abi";
import { findFeed, type ChainConfig } from "@/config/chains";
import type { PriceCheckState } from "./priceCheck";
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

const DEFAULT_LOG_REQUEST_LIMIT = 2_000;

class LogRequestLimitError extends Error {
  constructor() {
    super("The RPC log scan reached its request limit. Use an RPC with wider log ranges.");
  }
}

const rangeRejected = /(?:limited to a .* range|block range|ranges over .* blocks|query (?:returned more than|exceeds)|too many (?:results|logs)|response size exceeded)/i;

function createLogScanner(requestLimit: number) {
  let requests = 0;
  return async function scanRangesWithLimit<T>(ranges: readonly BlockRange[], read: (range: BlockRange) => Promise<T[]>): Promise<T[]> {
    const scan = async (range: BlockRange): Promise<T[]> => {
      if (++requests > requestLimit) throw new LogRequestLimitError();
      try {
        return await read(range);
      } catch (error) {
        if (range.fromBlock >= range.toBlock || !rangeRejected.test(String(error))) throw error;
        const mid = (range.fromBlock + range.toBlock) / 2n;
        return [...await scan({ fromBlock: range.fromBlock, toBlock: mid }), ...await scan({ fromBlock: mid + 1n, toBlock: range.toBlock })];
      }
    };
    return (await mapLimit(ranges, 4, scan)).flat();
  };
}

/** Split provider-rejected log ranges. A failed or incomplete scan does not become an empty result. */
export async function scanLogRanges<T>(
  ranges: readonly BlockRange[],
  read: (range: BlockRange) => Promise<T[]>,
  requestLimit = DEFAULT_LOG_REQUEST_LIMIT,
): Promise<T[]> {
  return createLogScanner(requestLimit)(ranges, read);
}

function factoryRanges(config: ChainConfig, latest: bigint, chunkLimit: number) {
  const startBlock = config.factoryDeployBlock;
  if (startBlock !== undefined && latest < startBlock) throw new Error("The RPC head is behind the factory deployment.");
  const boundedSpan = config.logChunkBlocks * BigInt(Math.min(chunkLimit, config.factoryScanLimits.rpcRequests));
  const maxScanBlocks = startBlock === undefined && config.maxScanBlocks < boundedSpan ? config.maxScanBlocks : boundedSpan;
  const ranges = scanRanges(latest, { startBlock, maxScanBlocks, chunkBlocks: config.logChunkBlocks });
  const fromBlock = ranges[0]?.fromBlock ?? latest;
  return { ranges, fromBlock, partial: fromBlock > (startBlock ?? 0n) };
}

const vaultCreatedEvent = getAbiItem({ abi: frogVaultFactoryAbi, name: "VaultCreated" });

export interface ScanResult<T> {
  items: T[];
  fromBlock: bigint;
  toBlock: bigint;
}

/** Factory-created vaults owned by the wallet now, including vaults transferred to it after creation. */
export async function fetchOwnedVaults(
  client: PublicClient,
  config: ChainConfig,
  owner: Address,
): Promise<ScanResult<{ vault: Address; blockNumber: bigint | null }> & { partial: boolean }> {
  if (!config.factory) throw new Error(`No factory configured for ${config.name}.`);
  const factory = config.factory;
  const latest = await client.getBlockNumber({ cacheTime: 0 });
  const { ranges, fromBlock, partial } = factoryRanges(config, latest, config.factoryScanLimits.discoveryChunks);
  const logs = await scanLogRanges(ranges, (range) =>
    client.getLogs({ address: factory, event: vaultCreatedEvent, ...range, strict: true }),
    config.factoryScanLimits.rpcRequests,
  );
  const candidates = new Map<string, { vault: Address; blockNumber: bigint | null }>();
  for (const log of logs) {
    if (!log.removed && sameAddress(log.address, factory) && log.args.vault) {
      candidates.set(log.args.vault.toLowerCase(), { vault: log.args.vault, blockNumber: log.blockNumber });
    }
  }
  const owned = await mapLimit([...candidates.values()], 6, async (entry) => {
    const nowOwnedBy = await client.readContract({ address: entry.vault, abi: frogVaultAbi, functionName: "owner" });
    return sameAddress(nowOwnedBy, owner) ? entry : undefined;
  });
  return { items: owned.filter((entry) => entry !== undefined), fromBlock, toBlock: latest, partial };
}

// ---------------------------------------------------------------------------------------------------------------------
// Factory origin: a vault added by address gets owner actions only after the configured factory confirms it created
// the vault. Factories from the mainnet hardening on answer `isVault(vault)` in one call, which works for a vault of
// any age; earlier factories (the deployed testnet ones) have no such function, so the browser looks for the
// factory's VaultCreated log instead. A look-alike contract (same ABI, different code or deployer) has neither.
// ---------------------------------------------------------------------------------------------------------------------

export type VaultOrigin =
  | { status: "verified"; factory: Address; createdFor?: Address; blockNumber: bigint | null; transactionHash: Hex | null }
  | { status: "unverified"; reason: string; partial?: true };

/**
 * The factory's `isVault` answer, or undefined when the factory has no such function (a pre-hardening factory: the call
 * reverts or returns no data). Any failure of the call itself also falls back to the log scan, which reports its own
 * errors; only non-viem errors (bugs) are rethrown.
 */
async function factoryIsVault(client: PublicClient, factory: Address, vault: Address): Promise<boolean | undefined> {
  try {
    return await client.readContract({ address: factory, abi: frogVaultFactoryAbi, functionName: "isVault", args: [vault] });
  } catch (error) {
    if (error instanceof BaseError) return undefined;
    throw error;
  }
}

export async function verifyVaultOrigin(client: PublicClient, config: ChainConfig, vault: Address): Promise<VaultOrigin> {
  const factory = config.factory;
  if (!factory) {
    return { status: "unverified", reason: `No FrogVaultFactory is configured for ${config.name}, so the vault's origin cannot be checked.` };
  }
  const code = await client.getCode({ address: vault });
  if (!code || code === "0x") return { status: "unverified", reason: "There is no contract at this address." };

  const registered = await factoryIsVault(client, factory, vault);
  if (registered === true) return { status: "verified", factory, blockNumber: null, transactionHash: null };
  if (registered === false) {
    return { status: "unverified", reason: `The configured factory ${factory} did not create this address. It may be a look-alike contract.` };
  }

  // Uncached: viem reuses a block number for a few seconds, which would leave a vault created in the last blocks
  // outside the scan and mark it unverified.
  const latest = await client.getBlockNumber({ cacheTime: 0 });
  const { ranges, fromBlock, partial } = factoryRanges(config, latest, config.factoryScanLimits.originChunks);
  const logs = await scanLogRanges(ranges, (range) =>
    client.getLogs({ address: factory, event: vaultCreatedEvent, args: { vault }, ...range, strict: true }),
    config.factoryScanLimits.rpcRequests,
  ).catch((error: unknown) => {
    if (error instanceof LogRequestLimitError) return undefined;
    throw error;
  });
  if (!logs) {
    return { status: "unverified", partial: true, reason: "The factory-origin scan reached the RPC request limit." };
  }
  const match = logs.find((log) => !log.removed && sameAddress(log.address, factory) && log.args.vault && sameAddress(log.args.vault, vault));
  if (match?.args.owner) {
    return {
      status: "verified",
      factory,
      createdFor: match.args.owner,
      blockNumber: match.blockNumber,
      transactionHash: match.transactionHash,
    };
  }
  const reason = `No VaultCreated event from the configured factory ${factory} names this address in blocks ${fromBlock} to ${latest}.`;
  return partial
    ? { status: "unverified", partial: true, reason: `${reason} Earlier blocks were outside the scan window.` }
    : { status: "unverified", reason: `${reason} It may be a look-alike contract.` };
}

// ---------------------------------------------------------------------------------------------------------------------
// Activity
// ---------------------------------------------------------------------------------------------------------------------

const tokenSetEvent = getAbiItem({ abi: frogVaultAbi, name: "TokenSet" });
const transferEvent = parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 value)");

const activityEvents = [
  getAbiItem({ abi: frogVaultAbi, name: "Executed" }),
  getAbiItem({ abi: frogVaultAbi, name: "GrantCreated" }),
  getAbiItem({ abi: frogVaultAbi, name: "GrantRateLimitSet" }),
  getAbiItem({ abi: frogVaultAbi, name: "GrantRevoked" }),
  tokenSetEvent,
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
  | "TokenReceived"
  | "OwnerCallExecuted";

/** An on-chain event affecting the vault. Token receipts include the emitting token address in `args`. */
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

/** Recent vault events and inbound ERC-20 transfers, newest first. Native value transfers emit no log. */
export async function fetchActivity(
  client: PublicClient, config: ChainConfig, vault: Address,
): Promise<ScanResult<ActivityItem> & { inboundTransfersPartial: boolean }> {
  const latest = await client.getBlockNumber({ cacheTime: 0 });
  const { rpcRequests, originChunks } = config.factoryScanLimits;
  const rangeBudget = config.logChunkBlocks * BigInt(rpcRequests);
  const ranges = scanRanges(latest, {
    startBlock: config.factoryDeployBlock,
    maxScanBlocks: config.maxScanBlocks < rangeBudget ? config.maxScanBlocks : rangeBudget,
    chunkBlocks: config.logChunkBlocks,
  });
  const fromBlock = ranges[0]?.fromBlock ?? latest;
  if (!ranges.length) return { items: [], fromBlock, toBlock: latest, inboundTransfersPartial: false };

  const scan = createLogScanner(rpcRequests);
  const logs = (await scan(ranges, (range) =>
    client.getLogs({ address: vault, events: activityEvents, ...range, strict: true }),
  )).filter((log) => !log.removed && sameAddress(log.address, vault));
  const items: ActivityItem[] = logs.map((log) => ({
    kind: log.eventName,
    args: log.args,
    blockNumber: log.blockNumber,
    logIndex: log.logIndex,
    transactionHash: log.transactionHash,
  }));

  const tokens = new Map<string, Address>(config.tokens.map(({ address }) => [address.toLowerCase(), address]));
  const addToken = (log: { address: Address; removed?: boolean; args: { token: Address; allowed: boolean } }) => {
    if (!log.removed && sameAddress(log.address, vault) && log.args.allowed) {
      tokens.set(log.args.token.toLowerCase(), log.args.token);
    }
  };
  for (const log of logs) if (log.eventName === "TokenSet") addToken(log);

  // Older whitelist events can name custom tokens whose transfers fall inside the recent activity window.
  const history = factoryRanges(config, latest, originChunks);
  let inboundTransfersPartial = history.partial;
  if (history.fromBlock < fromBlock) {
    const older = scanRanges(fromBlock - 1n, {
      startBlock: history.fromBlock,
      maxScanBlocks: fromBlock - history.fromBlock,
      chunkBlocks: config.logChunkBlocks,
    });
    try {
      const settings = await scan(older, (range) =>
        client.getLogs({ address: vault, event: tokenSetEvent, ...range, strict: true }),
      );
      for (const log of settings) addToken(log);
    } catch {
      inboundTransfersPartial = true;
    }
  }

  if (tokens.size > 0) {
    const addresses = [...tokens.values()];
    try {
      const transfers = await scan(ranges, (range) => client.getLogs({
        address: addresses, event: transferEvent, args: { to: vault }, ...range, strict: true,
      }));
      for (const log of transfers) {
        const { from, to, value } = log.args;
        if (log.removed || !tokens.has(log.address.toLowerCase()) || !sameAddress(to, vault) || sameAddress(from, vault) || value === 0n) continue;
        items.push({
          kind: "TokenReceived", args: { token: log.address, from, to, value },
          blockNumber: log.blockNumber, logIndex: log.logIndex, transactionHash: log.transactionHash,
        });
      }
    } catch {
      inboundTransfersPartial = true;
    }
  }
  return { items: sortActivity(items), fromBlock, toBlock: latest, inboundTransfersPartial };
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

/** How a token's USD value was read. Only "priced" carries usdValue and unitUsd. */
export type TokenPricing =
  | { kind: "priced"; feed: Address }
  | { kind: "not-priced"; reason: "no-feed" }
  | { kind: "stale" | "unavailable"; feed: Address };

export interface TokenView {
  address: Address;
  symbol: string;
  decimals: number | undefined;
  balance: bigint | undefined;
  config: TokenConfigInput;
  /** Chainlink USD estimate of the vault balance, when a feed is known and fresh. Display only. */
  usdValue?: number;
  /**
   * Whether the token could be priced: with the vault's configured feed whenever it has one, whether or not its price
   * check is on, else the chain config's feed. not-priced means no feed at all, so the value is unknown, never zero.
   */
  pricing?: TokenPricing;
  /** The vault's price check for the token: off is a supported owner choice that never blocks trading. */
  priceCheck?: PriceCheckState;
  /** Chainlink USD price for 1 whole token unit, derived directly from the fresh feed answer. */
  unitUsd?: number;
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
  /** Current native balance in the chain RPC’s base units, when available. */
  nativeBalance?: bigint;
  adapters: { address: Address; enabled: boolean }[];
  nowSeconds: bigint;
}

/** Most recent grants shown per vault. Older grants can still be looked up and revoked by id. */
export const MAX_GRANTS_SHOWN = 50n;
/** Page size for complete operator grant scans when a vault has more than MAX_GRANTS_SHOWN grants. */
export const GRANT_PAGE_SIZE = 50;
export const MAX_OPERATOR_GRANT_READS = 500;

export class OperatorGrantScanLimitError extends Error {
  constructor() {
    super("This vault has more than " + MAX_OPERATOR_GRANT_READS + " permissions. Review them individually or use another vault");
    this.name = "OperatorGrantScanLimitError";
  }
}

export interface CompleteOperatorGrantsResult {
  grants: GrantView[];
  nowSeconds: bigint;
  nextGrantId: bigint;
}

type GrantReadClient = Pick<PublicClient, "readContract" | "getBlock">;

/** Reads one grant and its rate-limit state. Returns undefined for an id the vault never issued. */
export async function fetchGrant(client: Pick<PublicClient, "readContract">, vault: Address, id: bigint): Promise<GrantView | undefined> {
  const contract = { address: vault, abi: frogVaultAbi } as const;
  const grant = await client.readContract({ ...contract, functionName: "getGrant", args: [id] });
  if (sameAddress(grant.operator, zeroAddress)) return undefined;
  const [remaining, windowResetsAt] = await client.readContract({ ...contract, functionName: "executionsRemaining", args: [id] });
  return { id, ...grant, remaining, windowResetsAt };
}

/**
 * Pages through every grant id issued on `vault` (1 .. nextGrantId - 1) and returns the complete set of
 * grants belonging to `operator` (newest first) alongside the current block timestamp.
 * Rejects vaults above the scan limit before reading a page so incomplete data cannot pass the hire guard.
 */
export async function fetchAllOperatorGrants(
  client: GrantReadClient,
  vault: Address,
  operator: Address,
  options: { pageSize?: number } = {},
): Promise<CompleteOperatorGrantsResult> {
  const requestedPageSize = options.pageSize ?? GRANT_PAGE_SIZE;
  const pageSize = Number.isFinite(requestedPageSize)
    ? Math.min(GRANT_PAGE_SIZE, Math.max(1, Math.floor(requestedPageSize)))
    : GRANT_PAGE_SIZE;
  const contract = { address: vault, abi: frogVaultAbi } as const;
  const [nextGrantId, block] = await Promise.all([
    client.readContract({ ...contract, functionName: "nextGrantId" }),
    client.getBlock(),
  ]);

  if (nextGrantId - 1n > BigInt(MAX_OPERATOR_GRANT_READS)) throw new OperatorGrantScanLimitError();

  const grants: GrantView[] = [];
  if (nextGrantId <= 1n) {
    return { grants, nowSeconds: block.timestamp, nextGrantId };
  }

  let cursor = nextGrantId - 1n;
  while (cursor >= 1n) {
    const ids: bigint[] = [];
    for (let count = 0; count < pageSize && cursor >= 1n; count++, cursor--) {
      ids.push(cursor);
    }
    const rawGrants = await Promise.all(
      ids.map(async (id) => ({
        id,
        grant: await client.readContract({ ...contract, functionName: "getGrant", args: [id] }),
      })),
    );
    const matching = rawGrants.filter(({ grant }) => sameAddress(grant.operator, operator));
    const hydrated = await Promise.all(
      matching.map(async ({ id, grant }): Promise<GrantView> => {
        const [remaining, windowResetsAt] = await client.readContract({
          ...contract,
          functionName: "executionsRemaining",
          args: [id],
        });
        return { id, ...grant, remaining, windowResetsAt };
      }),
    );
    grants.push(...hydrated);
  }

  return { grants, nowSeconds: block.timestamp, nextGrantId };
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
  raw: bigint | undefined,
  tokenDecimals: number,
): Promise<{ usdValue?: number; unitUsd?: number; priceUpdatedAt?: bigint }> {
  try {
    const [round, feedDecimals] = await Promise.all([
      client.readContract({ address: feed, abi: aggregatorV3Abi, functionName: "latestRoundData" }),
      client.readContract({ address: feed, abi: aggregatorV3Abi, functionName: "decimals" }),
    ]);
    const updatedAt = round[3];
    if (updatedAt <= 0n || updatedAt > nowSeconds || nowSeconds - updatedAt > BigInt(maxAgeSeconds)) return { priceUpdatedAt: updatedAt };
    const unitUsd = usdEstimate(10n ** BigInt(tokenDecimals), tokenDecimals, round[1], feedDecimals);
    const usdValue = raw !== undefined ? usdEstimate(raw, tokenDecimals, round[1], feedDecimals) : undefined;
    return { usdValue, unitUsd, priceUpdatedAt: updatedAt };
  } catch {
    return {};
  }
}

/** Classifies a USD read: priced when a fresh unit price came back, stale when the feed answered too old a round. */
export function tokenPricing(feed: Address | undefined, price: { unitUsd?: number; priceUpdatedAt?: bigint }): TokenPricing {
  if (!feed) return { kind: "not-priced", reason: "no-feed" };
  if (price.unitUsd !== undefined) return { kind: "priced", feed };
  return { kind: price.priceUpdatedAt !== undefined ? "stale" : "unavailable", feed };
}

/** Reads owner, grants with rate-limit state, token settings, balances, USD estimates, and adapter flags for one vault. */
export async function fetchVaultState(
  client: PublicClient,
  config: ChainConfig,
  vault: Address,
  extraTokens: readonly Address[] = [],
): Promise<VaultState> {
  const vaultContract = { address: vault, abi: frogVaultAbi } as const;

  const [owner, nextGrantId, block, nativeBalance] = await Promise.all([
    client.readContract({ ...vaultContract, functionName: "owner" }),
    client.readContract({ ...vaultContract, functionName: "nextGrantId" }),
    client.getBlock(),
    client.getBalance({ address: vault }).catch(() => undefined),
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
      // Price with the vault's own feed whenever one is configured, whether or not its price check is on, else the
      // chain config's feed. With neither, the token is not priced: its value is unknown, never zero.
      const vaultFeed = cfg.allowed && !sameAddress(cfg.feed, zeroAddress) ? cfg.feed : undefined;
      const feed = vaultFeed ?? known?.feed?.address;
      const maxAge = vaultFeed && cfg.maxStaleness > 0 ? cfg.maxStaleness : (findFeed(config, feed)?.heartbeatSeconds ?? 86_400) + 3_600;
      const price =
        feed && decimals !== undefined
          ? await readUsd(client, feed, maxAge, block.timestamp, balance, decimals)
          : {};
      const priceCheck: PriceCheckState | undefined = cfg.allowed ? (cfg.oracleCheckDisabled ? "off" : "on") : undefined;
      return { address, symbol, decimals, balance, config: cfg, ...price, pricing: tokenPricing(feed, price), priceCheck };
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
    nativeBalance,
    adapters,
    nowSeconds: block.timestamp,
  };
}

function sameAddress(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}
