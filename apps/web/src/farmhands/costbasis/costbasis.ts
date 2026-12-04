import { concatHex, keccak256, type Hex } from "viem";

export type BasisFill = { side: "buy" | "sell"; paid: bigint; got: bigint; at?: bigint };
export type BasisPrices = { assetE8: bigint; stableE8: bigint; assetDecimals: number; stableDecimals: number };

export class CostBasisError extends Error {
  constructor(readonly code: "oversell" | "price" | "invalid", message: string) {
    super(message);
    this.name = "CostBasisError";
  }
}

export function computePosition(fills: readonly BasisFill[]) {
  const position = {
    units: 0n, cost: 0n, bought: 0n, sold: 0n, paid: 0n, proceeds: 0n, realized: 0n,
    buys: 0n, sells: 0n, buysSinceSell: 0n,
  };
  for (const { side, paid, got } of fills) {
    if (paid < 0n || got < 0n) throw new CostBasisError("invalid", "A fill contains a negative amount.");
    if (side === "buy") {
      position.units += got;
      position.cost += paid;
      position.bought += got;
      position.paid += paid;
      position.buys++;
      position.buysSinceSell++;
    } else if (side === "sell") {
      if (paid > position.units) throw new CostBasisError("oversell", "A sell is larger than the position.");
      const removed = paid === position.units ? position.cost : position.cost * paid / position.units;
      position.units -= paid;
      position.cost -= removed;
      position.sold += paid;
      position.proceeds += got;
      position.realized += got - removed;
      position.sells++;
      position.buysSinceSell = 0n;
    } else {
      throw new CostBasisError("invalid", "A fill has an unknown side.");
    }
  }
  return position;
}

export type Position = ReturnType<typeof computePosition>;

const MAX_INT64 = (1n << 63n) - 1n;
const MIN_INT64 = -(1n << 63n);
const clampInt64 = (value: bigint) => value > MAX_INT64 ? MAX_INT64 : value < MIN_INT64 ? MIN_INT64 : value;
const validDecimals = (value: number) => Number.isInteger(value) && value >= 0 && value <= 36;

function priceScales({ assetDecimals, stableDecimals, assetE8, stableE8 }: BasisPrices) {
  if (assetE8 <= 0n || stableE8 <= 0n || !validDecimals(assetDecimals) || !validDecimals(stableDecimals)) {
    throw new CostBasisError("price", "A usable Chainlink price is required for both tokens.");
  }
  return { assetScale: 10n ** BigInt(assetDecimals), stableScale: 10n ** BigInt(stableDecimals) };
}

export function chainlinkPriceE8(answer: bigint, decimals: number): bigint {
  if (!validDecimals(decimals) || answer <= 0n) throw new CostBasisError("price", "The Chainlink price is unavailable.");
  return answer * 100_000_000n / (10n ** BigInt(decimals));
}

export function evaluatePosition({ units, cost }: Pick<Position, "units" | "cost">, prices: BasisPrices, upPct: bigint) {
  const { assetScale, stableScale } = priceScales(prices);
  if (units < 0n || cost < 0n) throw new CostBasisError("invalid", "The position or its cost is negative.");
  const progress = {
    basisE8: clampInt64(cost * prices.stableE8 / stableScale), valueE8: clampInt64(units * prices.assetE8 / assetScale),
    avgCostE8: 0n, upBps: 0n, targetBps: upPct * 100n, hasPosition: units > 0n && cost > 0n, reached: false,
  };
  if (!progress.hasPosition) return progress;

  const value = units * prices.assetE8 * stableScale;
  const basis = cost * prices.stableE8 * assetScale;
  const gain = (value - basis) * 10_000n;
  // A negative fraction floors to the next lower basis point, as in Go big.Int.Div.
  progress.upBps = clampInt64(gain / basis - (gain % basis < 0n ? 1n : 0n));
  progress.avgCostE8 = clampInt64(basis / (units * stableScale));
  progress.reached = value * 100n >= basis * (100n + upPct);
  return progress;
}

export function sellAmount(units: bigint, sharePct: bigint): bigint {
  if (units <= 0n || sharePct <= 0n) return 0n;
  return sharePct >= 100n ? units : units * sharePct / 100n;
}

/** Convert the raw stable budget at hire prices. Round the 110% cap and 200% budget independently. */
export function sellGrantLimits(buyBudget: bigint, prices: BasisPrices) {
  const { assetScale, stableScale } = priceScales(prices);
  if (buyBudget < 0n) throw new CostBasisError("invalid", "The buy budget is negative.");
  const numerator = buyBudget * prices.stableE8 * assetScale;
  const denominator = prices.assetE8 * stableScale * 100n;
  return { maxAmountPerTrade: ceilDivide(numerator * 110n, denominator), totalBudget: ceilDivide(numerator * 200n, denominator) };
}

/** Count only trailing sells under the current settings. Earlier sales still reduce the position. */
export function exitOf(fills: readonly BasisFill[], sharePct: bigint, resetAt = 0n) {
  let start = fills.length;
  while (start > 0 && fills[start - 1].side === "sell") start--;
  while (start < fills.length && (fills[start].at ?? 0n) < resetAt) start++;
  if (start === fills.length) return { open: false, start: -1, target: 0n, sold: 0n, remaining: 0n };

  const before = computePosition(fills.slice(0, start));
  const after = computePosition(fills);
  const target = sellAmount(before.units, sharePct);
  const sold = after.sold - before.sold;
  const left = sold < target ? target - sold : 0n;
  return { open: true, start, target, sold, remaining: left < after.units ? left : after.units };
}

export const ceilDivide = (numerator: bigint, denominator: bigint) => (numerator + denominator - 1n) / denominator;
export const EMPTY_FINGERPRINT: Hex = `0x${"00".repeat(32)}`;

export function fillFingerprint(txHashes: readonly Hex[]): Hex {
  return txHashes.reduce<Hex>((previous, hash) => keccak256(concatHex([previous, hash])), EMPTY_FINGERPRINT);
}
