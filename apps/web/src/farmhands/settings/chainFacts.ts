import { readGrantAuthority } from "@/lib/vaultSafety";
import { createPublicClient, http, parseAbi, zeroAddress, type Address, type PublicClient } from "viem";
import { aggregatorV3Abi, erc20Abi, frogVaultAbi, uniswapV3AdapterAbi } from "@/abi";
import type { ChainConfig } from "@/config/chains";
import { sameToken, type HireRegistry, type HireToken } from "@/config/hireRegistry";
import { decodeV3Path } from "@/lib/route";
import { quoteV3Path, withRouteDeadline } from "@/lib/routeAvailability";
import { MAX_GRANTS_SHOWN } from "@/lib/chainReads";
import { isLivePermit } from "@/lib/policy";
import { amountText } from "@/lib/tokens";
import { buildFloorSimulation, decodeFloorSimulation, type FloorResult, type VaultCall } from "@/lib/vaultCalls";
import type { BuiltGrant } from "../stockTrader";
import type { SettingsPermitContext, SettingsPermitGrant, SettingsPermitToken } from "./validation";

const v3FactoryAbi = parseAbi(["function getPool(address tokenA, address tokenB, uint24 fee) view returns (address)"]);
const factoryReaderAbi = parseAbi(["function factory() view returns (address)"]);
const poolAbi = parseAbi(["function liquidity() view returns (uint128)"]);
const oracleAdapterAbi = parseAbi([
  "function feeds(address token) view returns (address feed, uint32 maxStaleness)",
  "function quote(address tokenIn, address tokenOut, uint256 amountIn) view returns (uint256 amountOut)",
]);

export const HIRE_READ_TIMEOUT_MS = 8_000;
export const MAX_HIRE_ASSETS = 15;

export type HireCheckCode =
  | "rpc-unavailable" | "owner-mismatch" | "feed-fresh" | "feed-stale" | "feed-unavailable" | "spread-confirmation"
  | "route-exists" | "route-missing" | "quote-passes" | "price-blocked" | "price-check-off" | "quote-unavailable" | "inventory-low"
  | "operator-funded" | "operator-unfunded" | "stable-low" | "stable-unavailable" | "unbounded-price";
export type HireCheck = {
  code: HireCheckCode;
  severity: "ok" | "warning" | "blocking";
  text: string;
  token?: Address;
  side?: BuiltGrant["side"];
};
export type HirePrice = { answer: bigint; decimals: number; updatedAt: bigint };
export type HireSnapshot = {
  blockNumber: bigint;
  nowSeconds: bigint;
  owner: Address;
  vault: Address;
  operator: Address;
  firstGrantId: bigint;
  prices: ReadonlyMap<string, HirePrice>;
  stableBalance?: bigint;
  operatorGasBalance?: bigint;
  checks: HireCheck[];
};
export type HireSnapshotResult = { snapshot: HireSnapshot; checks: HireCheck[] } | { snapshot?: undefined; checks: HireCheck[] };

const hireReadClients = new Map<string, PublicClient>();

export function hireReadClient(config: ChainConfig) {
  const existing = hireReadClients.get(config.rpcUrl);
  if (existing) return existing;
  const client = createPublicClient({
    transport: http(config.rpcUrl, { timeout: 2_000, retryCount: 0 }),
    cacheTime: 4_000,
  });
  hireReadClients.set(config.rpcUrl, client);
  return client;
}

/** Never use a partial grant window to authorize an atomic replacement. */
export async function readLiveHireGrantIds(client: PublicClient, input: {
  vault: Address; operator: Address; snapshot?: Pick<HireSnapshot, "blockNumber" | "nowSeconds" | "firstGrantId">;
}): Promise<bigint[] | undefined> {
  const deadline = AbortSignal.timeout(HIRE_READ_TIMEOUT_MS);
  const read = async () => {
    const head = input.snapshot ?? await client.getBlock({ blockTag: "latest", includeTransactions: false })
      .then(({ number, timestamp }) => ({ blockNumber: number, nowSeconds: timestamp, firstGrantId: undefined }));
    if (!head || head.blockNumber === null) return undefined;
    const contract = { address: input.vault, abi: frogVaultAbi, blockNumber: head.blockNumber } as const;
    const nextId = head.firstGrantId ?? await client.readContract({ ...contract, functionName: "nextGrantId" });
    if (nextId < 1n) return undefined;
    const live: bigint[] = [];
    for (let first = 1n; first < nextId; first += 12n) {
      deadline.throwIfAborted();
      const count = Number(nextId - first < 12n ? nextId - first : 12n);
      const ids = Array.from({ length: count }, (_, i) => first + BigInt(i));
      const grants = await Promise.all(ids.map((id) => readGrantAuthority(client, input.vault, id, head.blockNumber ?? undefined)));
      grants.forEach((grant, i) => {
        if (sameToken(grant.operator, input.operator) && isLivePermit(grant, head.nowSeconds)) live.push(ids[i]);
      });
    }
    return live;
  };
  return withRouteDeadline(read().catch(() => undefined), () => undefined, HIRE_READ_TIMEOUT_MS);
}

function freshFeedCheck(checks: HireCheck[], token: HireToken, code: "feed-fresh" | "feed-stale" | "feed-unavailable") {
  checks.push({
    token: token.address, code, severity: code === "feed-fresh" ? "ok" : "blocking",
    text: code === "feed-fresh" ? `The ${token.symbol} price feed is fresh.`
      : code === "feed-stale" ? `The ${token.symbol} price feed is stale.` : `Could not verify the ${token.symbol} price feed.`,
  });
}

async function readPrice(client: PublicClient, token: HireToken, blockNumber: bigint, nowSeconds: bigint): Promise<HirePrice | "feed-stale" | "feed-unavailable"> {
  try {
    const feed = { address: token.feed.address, abi: aggregatorV3Abi, blockNumber } as const;
    const [round, decimals, tokenDecimals] = await Promise.all([
      client.readContract({ ...feed, functionName: "latestRoundData" }),
      client.readContract({ ...feed, functionName: "decimals" }),
      client.readContract({ address: token.address, abi: erc20Abi, functionName: "decimals", blockNumber }),
    ]);
    const [id, answer, , updatedAt, answeredInRound] = round;
    if (id === 0n || answeredInRound < id || answer <= 0n || decimals !== token.feed.decimals || tokenDecimals !== token.decimals) return "feed-unavailable";
    if (updatedAt === 0n || updatedAt > nowSeconds || nowSeconds - updatedAt > BigInt(token.feed.heartbeatSeconds + 3_600)) return "feed-stale";
    return { answer, decimals, updatedAt };
  } catch {
    return "feed-unavailable";
  }
}

export async function readHireSnapshot(
  client: PublicClient, input: { vault: Address; owner: Address; operator: Address; tokens: readonly HireToken[]; stable: HireToken },
): Promise<HireSnapshotResult> {
  const { vault, owner, operator, tokens, stable } = input;
  if (!tokens.length || tokens.length > MAX_HIRE_ASSETS + 1) throw new Error("Invalid number of basket tokens.");
  const fallback = (): HireSnapshotResult => ({ checks: [{ code: "rpc-unavailable", severity: "blocking", text: "Could not read the chain. Try again." }] });
  return withRouteDeadline((async (): Promise<HireSnapshotResult> => {
    try {
      const block = await client.getBlock({ blockTag: "latest", includeTransactions: false });
      if (block.number === null) return fallback();
      const blockNumber = block.number;
      const request = { address: vault, abi: frogVaultAbi, blockNumber } as const;
      const [currentOwner, firstGrantId, gas, stableBalance, pricesRead] = await Promise.all([
        client.readContract({ ...request, functionName: "owner" }),
        client.readContract({ ...request, functionName: "nextGrantId" }),
        client.getBalance({ address: operator, blockNumber }).catch(() => undefined),
        client.readContract({ address: stable.address, abi: erc20Abi, functionName: "balanceOf", args: [vault], blockNumber }).catch(() => undefined),
        Promise.all(tokens.map((token) => readPrice(client, token, blockNumber, block.timestamp))),
      ]);
      if (!sameToken(owner, currentOwner)) return { checks: [{ code: "owner-mismatch", severity: "blocking", text: "Connect the current vault owner." }] };
      const checks: HireCheck[] = [];
      const prices = new Map<string, HirePrice>();
      tokens.forEach((token, index) => {
        const found = pricesRead[index];
        freshFeedCheck(checks, token, typeof found === "string" ? found : "feed-fresh");
        if (typeof found !== "string") prices.set(token.address.toLowerCase(), found);
      });
      checks.push(gas !== undefined && gas > 0n
        ? { code: "operator-funded", severity: "ok", text: "The operator has native gas funds." }
        : { code: "operator-unfunded", severity: "warning", text: gas === 0n ? "The operator needs native gas funds." : "Could not check the operator’s gas balance." });
      if (stableBalance === undefined) checks.push({ code: "stable-unavailable", severity: "warning", text: `Could not check the vault’s ${stable.symbol} balance.` });
      return { snapshot: { blockNumber, nowSeconds: block.timestamp, owner, vault, operator, firstGrantId, prices, stableBalance, operatorGasBalance: gas, checks }, checks };
    } catch {
      return fallback();
    }
  })(), fallback, HIRE_READ_TIMEOUT_MS);
}

type ExpectedPair = { in: Address; out: Address };
type ActivePermitGrant = SettingsPermitGrant & { adapter: Address };
type ActiveHirePermit = SettingsPermitContext & {
  grants: readonly (ActivePermitGrant & { adapterEnabled: boolean })[];
  tokens: readonly SettingsPermitToken[];
  updateAdapterEnabled: boolean;
};

/** Read the newest live permit for each selected pair and its current price protections at one block. */
export async function readActiveHirePermit(
  client: PublicClient,
  request: { vault: Address; operator: Address; chainId: number; stableDecimals: number; pairs: readonly ExpectedPair[]; updateAdapter: Address },
): Promise<ActiveHirePermit | undefined> {
  const pairKey = (from: Address, to: Address) => `${from.toLowerCase()}:${to.toLowerCase()}`;
  const needed = new Set(request.pairs.map((pair) => pairKey(pair.in, pair.out)));
  const tokenAddresses = new Map(request.pairs.flatMap(({ in: from, out }) =>
    [[from.toLowerCase(), from], [out.toLowerCase(), out]] as const));
  if (tokenAddresses.size > MAX_HIRE_ASSETS + 1 || needed.size > MAX_HIRE_ASSETS * 2) return undefined;
  const fallback = () => undefined;
  return withRouteDeadline((async () => {
    try {
      const block = await client.getBlock({ blockTag: "latest", includeTransactions: false });
      if (block.number === null) return undefined;
      const scoped = { address: request.vault, abi: frogVaultAbi, blockNumber: block.number } as const;
      const nextGrantId = await client.readContract({ ...scoped, functionName: "nextGrantId" });
      const first = nextGrantId > MAX_GRANTS_SHOWN ? nextGrantId - MAX_GRANTS_SHOWN : 1n;
      const grants: ActivePermitGrant[] = [];
      for (let end = nextGrantId; end > first && needed.size > 0;) {
        const count = Number(end - first > 6n ? 6n : end - first);
        const ids = Array.from({ length: count }, (_, i) => end - 1n - BigInt(i));
        end -= BigInt(count);
        const reads = await Promise.all(ids.map((id) => readGrantAuthority(client, request.vault, id, block.number ?? undefined)));
        reads.forEach((grant, i) => {
          if (!sameToken(request.operator, grant.operator) || grant.revoked || grant.expiry <= block.timestamp ||
              !needed.delete(pairKey(grant.tokenIn, grant.tokenOut))) return;
          grants.push({
            grantId: ids[i].toString(), in: grant.tokenIn, out: grant.tokenOut, adapter: grant.adapter,
            maxAmountPerTrade: grant.maxAmountPerTrade.toString(),
            totalBudget: grant.totalBudget.toString(), expiry: Number(grant.expiry), revoked: false,
            maxExecutionsPerWindow: grant.maxExecutionsPerWindow, windowSeconds: grant.windowSeconds,
          });
        });
      }
      const adapters = new Set([request.updateAdapter, ...grants.map(({ adapter }) => adapter)]
        .map((address) => address.toLowerCase() as Address));
      const [tokens, enabled] = await Promise.all([
        Promise.all([...tokenAddresses.values()].map(async (address): Promise<SettingsPermitToken> => {
          const config = await client.readContract({ ...scoped, functionName: "getToken", args: [address] });
          if (!config.allowed || config.oracleCheckDisabled || config.feed === zeroAddress) return { address, ...config };
          const [round, answer, , updatedAt, answeredInRound] = await client.readContract({
            address: config.feed, abi: aggregatorV3Abi, blockNumber: scoped.blockNumber, functionName: "latestRoundData",
          });
          return { address, ...config, feedUpdatedAt: Number(updatedAt), feedAnswer: answer.toString(),
            feedRoundValid: round > 0n && answeredInRound >= round };
        })),
        Promise.all([...adapters].map(async (adapter) => [adapter, await client.readContract({
          ...scoped, functionName: "isAdapterEnabled", args: [adapter],
        })] as const)),
      ]);
      const enabledByAdapter = new Map<string, boolean>(enabled);
      return {
        chainId: request.chainId, now: Number(block.timestamp), stableDecimals: request.stableDecimals, tokens,
        updateAdapterEnabled: enabledByAdapter.get(request.updateAdapter.toLowerCase()) === true,
        grants: grants.map((grant) => ({ ...grant, adapterEnabled: enabledByAdapter.get(grant.adapter.toLowerCase()) === true })),
      };
    } catch {
      return undefined;
    }
  })(), fallback, HIRE_READ_TIMEOUT_MS);
}

type RouteQuote = { kind: "quoted"; amount: bigint; inventory?: bigint } | { kind: "missing" };

async function readRouteQuote(
  client: PublicClient, config: ChainConfig, grant: BuiltGrant, blockNumber: bigint,
): Promise<RouteQuote> {
  const { tokenIn, tokenOut, adapter, maxAmountPerTrade } = grant.params;
  if (grant.encoding === "token-pair") {
    const request = { address: adapter, abi: oracleAdapterAbi, blockNumber } as const;
    const [inFeed, outFeed] = await Promise.all([
      client.readContract({ ...request, functionName: "feeds", args: [tokenIn] }),
      client.readContract({ ...request, functionName: "feeds", args: [tokenOut] }),
    ]);
    if (inFeed[0] === zeroAddress || outFeed[0] === zeroAddress) return { kind: "missing" };
    const [amount, inventory] = await Promise.all([
      client.readContract({ ...request, functionName: "quote", args: [tokenIn, tokenOut, maxAmountPerTrade] }),
      client.readContract({ address: tokenOut, abi: erc20Abi, functionName: "balanceOf", args: [adapter], blockNumber }),
    ]);
    return { kind: "quoted", amount, inventory };
  }
  const v3 = config.uniswapV3;
  if (grant.encoding !== "uniswap-v3-path" || !v3) return { kind: "missing" };
  const router = await client.readContract({ address: adapter, abi: uniswapV3AdapterAbi, functionName: "router", blockNumber });
  if (!sameToken(router, v3.swapRouter02)) return { kind: "missing" };
  const [factory, quoteFactory] = await Promise.all([
    client.readContract({ address: router, abi: factoryReaderAbi, functionName: "factory", blockNumber }),
    client.readContract({ address: v3.quoterV2, abi: factoryReaderAbi, functionName: "factory", blockNumber }),
  ]);
  if (!sameToken(factory, quoteFactory)) return { kind: "missing" };
  const path = decodeV3Path(grant.route);
  if (path.fees.length !== 1 || !sameToken(path.tokens[0], tokenIn) || !sameToken(path.tokens[1], tokenOut)) return { kind: "missing" };
  const [fee] = path.fees;
  const pool = await client.readContract({ address: factory, abi: v3FactoryAbi, functionName: "getPool", args: [tokenIn, tokenOut, fee], blockNumber });
  if (pool === zeroAddress || await client.readContract({ address: pool, abi: poolAbi, functionName: "liquidity", blockNumber }) === 0n) {
    return { kind: "missing" };
  }
  return { kind: "quoted", amount: await quoteV3Path(client, v3.quoterV2, grant.route, maxAmountPerTrade, blockNumber) };
}

export async function checkHireRoutes(
  client: PublicClient, config: ChainConfig, registry: HireRegistry, snapshot: HireSnapshot,
  setupCalls: readonly VaultCall[], grants: readonly BuiltGrant[],
): Promise<HireCheck[]> {
  const { blockNumber, owner, vault, firstGrantId } = snapshot;
  if (grants.length > MAX_HIRE_ASSETS * 2) throw new Error("Too many basket grants to check.");
  const tokens = registry.settlement ? [registry.settlement, ...registry.assets] : registry.assets;
  const meta = (address: Address) => tokens.find((token) => sameToken(token.address, address));
  function label(grant: BuiltGrant) {
    const asset = grant.side === "buy" ? grant.params.tokenOut : grant.params.tokenIn;
    return { token: asset, side: grant.side, pair: `${meta(asset)?.symbol ?? asset} ${grant.side === "buy" ? "buys" : "sells"}` };
  }
  const unavailable = (grant: BuiltGrant): HireCheck => {
    const { pair, ...id } = label(grant);
    return { ...id, code: "quote-unavailable", severity: "warning", text: `Could not compare ${pair} with the vault’s price floor.` };
  };
  const batch = buildFloorSimulation(setupCalls, grants.map(({ params }) => params), firstGrantId);
  const floors = client.call({ account: owner, to: vault, data: batch.data, blockNumber })
    .then(({ data }): FloorResult[] => data ? decodeFloorSimulation(data, batch.floorOffset) : [])
    .catch((): FloorResult[] => []);
  const reads = Promise.all(grants.map(async (grant, index): Promise<HireCheck[]> => {
    const { pair, ...id } = label(grant);
    try {
      const quote = await readRouteQuote(client, config, grant, blockNumber);
      if (quote.kind === "missing") return [{ ...id, code: "route-missing", severity: "blocking", text: `No usable route exists for ${pair}.` }];
      const result: HireCheck[] = [{ ...id, code: "route-exists", severity: "ok", text: `A route exists for ${pair}.` }];
      const floor = (await floors)[index];
      const out = meta(grant.params.tokenOut) ?? { symbol: grant.params.tokenOut };
      if (floor && !floor.oracleChecked && quote.amount > 0n) {
        // The price check is off for a token in the pair: the vault sets no floor, and the Farmhand bounds each trade
        // by a fresh quote like this one less the owner's slippage limit. A supported choice, not a blocker.
        result.push({
          ...id, code: "price-check-off", severity: "ok",
          text: `Price check off for ${pair}; trades use your slippage limit below a fresh quote. Quote ${amountText(quote.amount, out)}.`,
        });
      } else if (!floor?.oracleChecked || floor.floor <= 0n) result.push(unavailable(grant));
      else {
        const blocked = quote.amount < floor.floor;
        const comparison = `Quote ${amountText(quote.amount, out)}; minimum ${amountText(floor.floor, out)}.`;
        result.push({
          ...id, code: blocked ? "price-blocked" : "quote-passes", severity: blocked ? "warning" : "ok",
          text: blocked ? `${pair} are blocked by the price check right now. ${comparison}` : `${pair} pass the price check right now. ${comparison}`,
        });
      }
      if (quote.inventory !== undefined && quote.inventory < quote.amount) {
        result.push({ ...id, code: "inventory-low", severity: "warning", text: `The testnet adapter has insufficient inventory for ${pair}.` });
      }
      return result;
    } catch {
      return [unavailable(grant)];
    }
  })).then((checks) => checks.flat());
  return withRouteDeadline(reads, () => grants.map(unavailable), HIRE_READ_TIMEOUT_MS);
}
