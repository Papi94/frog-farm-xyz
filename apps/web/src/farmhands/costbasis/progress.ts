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

async function readTokenPrice(client: PublicClient, vault: Address, token: Address, blockNumber: bigint, now: bigint) {
  const config = await client.readContract({ address: vault, abi: frogVaultAbi, functionName: "getToken", args: [token], blockNumber });
  if (!config.allowed || config.oracleCheckDisabled || config.feed === zeroAddress || config.maxStaleness === 0) return undefined;
  const feed = { address: config.feed, abi: aggregatorV3Abi, blockNumber } as const;
  const [round, decimals, tokenDecimals] = await Promise.all([
    client.readContract({ ...feed, functionName: "latestRoundData" }),
    client.readContract({ ...feed, functionName: "decimals" }),
    client.readContract({ address: token, abi: erc20Abi, functionName: "decimals", blockNumber }),
  ]);
  const [id, answer, , updatedAt, answeredInRound] = round;
  if (id === 0n || answeredInRound < id || answer <= 0n || updatedAt === 0n || updatedAt > now ||
      now - updatedAt > BigInt(config.maxStaleness) || tokenDecimals > 36) return undefined;
  const priceE8 = chainlinkPriceE8(answer, decimals);
  return priceE8 > 0n ? { priceE8, tokenDecimals } : undefined;
}

/** Value both legs from the vault's own feeds at a single chain block. */
export async function readCostBasisPrices(client: PublicClient, { vault, asset, stable }: Pick<TakeProfitPosition, "vault" | "asset" | "stable">) {
  const prices = (async (): Promise<BasisPrices | undefined> => {
    const block = await client.getBlock({ blockTag: "latest", includeTransactions: false });
    if (block.number === null) return undefined;
    const [assetPrice, stablePrice] = await Promise.all([
      readTokenPrice(client, vault, asset, block.number, block.timestamp),
      readTokenPrice(client, vault, stable, block.number, block.timestamp),
    ]);
    return assetPrice && stablePrice ? {
      assetE8: assetPrice.priceE8, stableE8: stablePrice.priceE8, assetDecimals: assetPrice.tokenDecimals, stableDecimals: stablePrice.tokenDecimals,
    } : undefined;
  })();
  return withRouteDeadline(prices.catch(() => undefined), () => undefined, HIRE_READ_TIMEOUT_MS);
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
export function positionProgress(ledger: FillsLedger, input: TakeProfitPosition, prices?: BasisPrices) {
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
  const upNowPct = valued?.hasPosition ? valued.upBps : undefined;
  const currentValuation = valued ? { ...valued, upNowPct, targetPct: valued.targetBps, source: "current-chainlink" as const,
    label: "At current Chainlink price" } : undefined;
  return {
    ledger, fills, position, exit, prices, currentValuation, basisE8: valued?.basisE8, valueE8: valued?.valueE8, avgCostE8: valued?.avgCostE8,
    // These names follow the journal. Both percentages are basis points.
    upNowPct, targetPct: BigInt(upPct) * 100n, reached: valued?.reached,
  };
}
