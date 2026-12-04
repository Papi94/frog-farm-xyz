import { zeroAddress, type Address, type Hex, type PublicClient } from "viem";
import { aggregatorV3Abi, erc20Abi, frogVaultAbi } from "@/abi";
import { withRouteDeadline } from "@/lib/routeAvailability";
import { HIRE_READ_TIMEOUT_MS } from "../settings/chainFacts";
import { chainlinkPriceE8, computePosition, evaluatePosition, exitOf, type BasisFill, type BasisPrices } from "./costbasis";
import type { FillsLedger, LedgerFill } from "./indexer";

export type TakeProfitPosition = {
  vault: Address; stable: Address; asset: Address;
  buyGrantId: bigint; sellGrantId: bigint;
  /** Whole percentage points from the signed exit settings. */
  upPct: number;
  sellSharePct?: 25 | 50 | 100;
  /** The verified current settings transaction's block timestamp, in seconds. */
  resetAt?: bigint;
  /** Binding for numeric reasons from a verified runner report. */
  settingsHash?: Hex;
  assetSymbol?: string;
  primaryReportGrantId?: bigint;
};

/** Optional evidence from the runner's journal (`basis.book` or `position.fingerprint`). */
export type JournalBasisEvidence = {
  fingerprint: Hex;
  count?: number;
  in?: Readonly<Record<string, string>>;
  out?: Readonly<Record<string, string>>;
};

/** Why a cost-basis price could not be read. no-feed: the vault has no feed for the token, so it is not priced. */
export type NotPricedReason = "not-allowed" | "no-feed" | "feed-stale" | "feed-invalid";

/** A cost-basis valuation read: priced, or a typed reason a token is not priced. Never a zero price. */
export type CostBasisPriceRead =
  | { kind: "priced"; prices: BasisPrices }
  | { kind: "not-priced"; token: Address; reason: NotPricedReason }
  | { kind: "unavailable" };

/** Default feed age for a token whose price check is off and whose vault setting carries no maxStaleness. */
const PRICE_CHECK_OFF_MAX_AGE = 90_000;

type TokenPriceRead = { kind: "priced"; priceE8: bigint; tokenDecimals: number } | { kind: "not-priced"; reason: NotPricedReason };

async function readTokenPrice(client: PublicClient, vault: Address, token: Address, blockNumber: bigint, now: bigint): Promise<TokenPriceRead> {
  const config = await client.readContract({ address: vault, abi: frogVaultAbi, functionName: "getToken", args: [token], blockNumber });
  if (!config.allowed) return { kind: "not-priced", reason: "not-allowed" };
  // The configured feed prices the token whether or not the vault's price check is on. No feed: not priced.
  if (config.feed === zeroAddress) return { kind: "not-priced", reason: "no-feed" };
  const maxAge = config.maxStaleness > 0 ? config.maxStaleness : config.oracleCheckDisabled ? PRICE_CHECK_OFF_MAX_AGE : 0;
  if (maxAge === 0) return { kind: "not-priced", reason: "feed-stale" };
  const feed = { address: config.feed, abi: aggregatorV3Abi, blockNumber } as const;
  const [round, decimals, tokenDecimals] = await Promise.all([
    client.readContract({ ...feed, functionName: "latestRoundData" }),
    client.readContract({ ...feed, functionName: "decimals" }),
    client.readContract({ address: token, abi: erc20Abi, functionName: "decimals", blockNumber }),
  ]);
  const [id, answer, , updatedAt, answeredInRound] = round;
  if (id === 0n || answeredInRound < id || answer <= 0n || tokenDecimals > 36) return { kind: "not-priced", reason: "feed-invalid" };
  if (updatedAt === 0n || updatedAt > now || now - updatedAt > BigInt(maxAge)) return { kind: "not-priced", reason: "feed-stale" };
  const priceE8 = chainlinkPriceE8(answer, decimals);
  return priceE8 > 0n ? { kind: "priced", priceE8, tokenDecimals } : { kind: "not-priced", reason: "feed-invalid" };
}

/** Value both legs from the vault's own feeds at a single chain block, whether or not their price checks are on. */
export async function readCostBasisPrices(client: PublicClient, { vault, asset, stable }: Pick<TakeProfitPosition, "vault" | "asset" | "stable">) {
  const prices = (async (): Promise<CostBasisPriceRead> => {
    const block = await client.getBlock({ blockTag: "latest", includeTransactions: false });
    if (block.number === null) return { kind: "unavailable" };
    const [assetPrice, stablePrice] = await Promise.all([
      readTokenPrice(client, vault, asset, block.number, block.timestamp),
      readTokenPrice(client, vault, stable, block.number, block.timestamp),
    ]);
    if (assetPrice.kind !== "priced") return { kind: "not-priced", token: asset, reason: assetPrice.reason };
    if (stablePrice.kind !== "priced") return { kind: "not-priced", token: stable, reason: stablePrice.reason };
    return { kind: "priced", prices: {
      assetE8: assetPrice.priceE8, stableE8: stablePrice.priceE8, assetDecimals: assetPrice.tokenDecimals, stableDecimals: stablePrice.tokenDecimals,
    } };
  })();
  const unavailable = (): CostBasisPriceRead => ({ kind: "unavailable" });
  return withRouteDeadline(prices.catch(unavailable), unavailable, HIRE_READ_TIMEOUT_MS);
}

export function basisVerification(ledger: FillsLedger, journal?: JournalBasisEvidence) {
  if (!journal) return { status: "unverified", reason: "journal-unavailable" } as const;
  if (ledger.fingerprint.toLowerCase() !== journal.fingerprint.toLowerCase()) {
    return { status: "unverified", reason: "journal-mismatch" } as const;
  }
  if (journal.count === undefined) return { status: "unverified", reason: "journal-totals-unavailable" } as const;
  const agree = ledger.count === journal.count && ledger.byGrant.every(({ grantId, amountIn, amountOut }) =>
    amountIn.toString() === (journal.in?.[grantId] ?? "0") && amountOut.toString() === (journal.out?.[grantId] ?? "0"));
  return agree ? { status: "verified" } as const : { status: "unverified", reason: "journal-mismatch" } as const;
}

/** Build the indexer's position for the selected pair. Status separately records journal reconciliation. */
export function positionProgress(ledger: FillsLedger, input: TakeProfitPosition, read?: BasisPrices | CostBasisPriceRead) {
  const priceRead: CostBasisPriceRead = !read ? { kind: "unavailable" } : "kind" in read ? read : { kind: "priced", prices: read };
  const prices = priceRead.kind === "priced" ? priceRead.prices : undefined;
  const { stable, asset, buyGrantId, sellGrantId, upPct, sellSharePct, resetAt } = input;
  if (!Number.isInteger(upPct) || upPct < 5 || upPct > 500 || stable.toLowerCase() === asset.toLowerCase()) {
    throw new Error("Choose a valid take-profit target and token pair.");
  }
  const buyId = buyGrantId.toString();
  const sellId = sellGrantId.toString();
  const fills = ledger.fills.map((fill): LedgerFill & Pick<BasisFill, "side"> => {
    const side = fill.grantId === buyId ? "buy" : fill.grantId === sellId ? "sell" : undefined;
    const [tokenIn, tokenOut] = side === "buy" ? [stable, asset] : [asset, stable];
    if (!side || fill.tokenIn.toLowerCase() !== tokenIn.toLowerCase() || fill.tokenOut.toLowerCase() !== tokenOut.toLowerCase()) {
      throw new Error("A fill does not match the selected take-profit grants and tokens.");
    }
    return { ...fill, side };
  });
  const basisFills = fills.map(({ side, amountIn, amountOut, blockTime }): BasisFill =>
    ({ side, paid: amountIn, got: amountOut, at: blockTime }));
  const position = computePosition(basisFills);
  const exit = sellSharePct === undefined ? undefined : exitOf(basisFills, BigInt(sellSharePct), resetAt);
  const valued = prices ? evaluatePosition(position, prices, BigInt(upPct)) : undefined;
  const atCurrentPrice = valued ? {
    ...valued,
    upNowPct: valued.hasPosition ? valued.upBps : undefined,
    source: "current-chainlink" as const,
    label: "At current Chainlink price",
  } : undefined;
  // valuation says why atCurrentPrice is absent: a token with no feed is "not-priced", never valued at zero.
  const valuation = priceRead.kind === "priced" ? { kind: "priced" as const } : priceRead;
  return { ledger, fills, position, exit, targetPct: BigInt(upPct) * 100n, atCurrentPrice, valuation };
}
