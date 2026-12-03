import { getAbiItem, type Address, type Log, type PublicClient } from "viem";
import { erc20Abi, frogVaultAbi, frogVaultFactoryAbi } from "@/abi";
import type { ChainConfig } from "@/config/chains";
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
const executedEvent = getAbiItem({ abi: frogVaultAbi, name: "Executed" });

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
  const latest = await client.getBlockNumber();
  const ranges = scanRanges(latest, {
    startBlock: config.factoryDeployBlock,
    maxScanBlocks: config.maxScanBlocks,
    chunkBlocks: config.logChunkBlocks,
  });
  const chunks = await mapLimit(ranges, 4, (r) =>
    client.getLogs({ address: factory, event: vaultCreatedEvent, args: { owner }, ...r }),
  );
  const items = chunks.flat().flatMap((log) => (log.args.vault ? [{ vault: log.args.vault, blockNumber: log.blockNumber }] : []));
  return { items, fromBlock: ranges[0]?.fromBlock ?? latest, toBlock: latest };
}

export interface ExecutedActivity {
  grantId: bigint;
  operator: Address;
  tokenIn: Address;
  tokenOut: Address;
  amountIn: bigint;
  amountOut: bigint;
  minAmountOut: bigint;
  routeHash: `0x${string}`;
  blockNumber: bigint | null;
  transactionHash: `0x${string}` | null;
}

/** Recent Executed events from a vault, newest first. */
export async function fetchActivity(
  client: PublicClient,
  config: ChainConfig,
  vault: Address,
): Promise<ScanResult<ExecutedActivity>> {
  const latest = await client.getBlockNumber();
  const ranges = scanRanges(latest, {
    startBlock: config.factoryDeployBlock,
    maxScanBlocks: config.maxScanBlocks,
    chunkBlocks: config.logChunkBlocks,
  });
  const chunks = await mapLimit(ranges, 4, (r) => client.getLogs({ address: vault, event: executedEvent, ...r }));
  const items = chunks
    .flat()
    .map((log) => toActivity(log))
    .filter((a): a is ExecutedActivity => a !== null)
    .reverse();
  return { items, fromBlock: ranges[0]?.fromBlock ?? latest, toBlock: latest };
}

function toActivity(log: Log<bigint, number, false, typeof executedEvent>): ExecutedActivity | null {
  const a = log.args;
  if (a.grantId === undefined || !a.operator || !a.tokenIn || !a.tokenOut || !a.routeHash) return null;
  return {
    grantId: a.grantId,
    operator: a.operator,
    tokenIn: a.tokenIn,
    tokenOut: a.tokenOut,
    amountIn: a.amountIn ?? 0n,
    amountOut: a.amountOut ?? 0n,
    minAmountOut: a.minAmountOut ?? 0n,
    routeHash: a.routeHash,
    blockNumber: log.blockNumber,
    transactionHash: log.transactionHash,
  };
}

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
}

export interface TokenView {
  address: Address;
  symbol: string;
  decimals: number | undefined;
  balance: bigint | undefined;
  config: TokenConfigInput;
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

/** Most recent grants shown per vault. */
export const MAX_GRANTS_SHOWN = 50n;

/** Reads owner, grants, token settings, balances, and adapter flags for one vault. */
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
  const grants: GrantView[] = await Promise.all(
    ids.map(async (id) => ({
      id,
      ...(await client.readContract({ ...vaultContract, functionName: "getGrant", args: [id] })),
    })),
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
      return { address, symbol, decimals, balance, config: cfg };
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
