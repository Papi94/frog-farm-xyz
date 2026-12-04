import type { Hex } from "viem";
import { expect, it } from "vitest";
import vectors from "../../../../../schemas/farmhands/costbasis-vectors.json";
import { computePosition, evaluatePosition, exitOf, fillFingerprint, sellAmount, sellGrantLimits, type BasisFill } from "./costbasis";

const pricesFrom = ({ assetE8, stableE8, ...decimals }: typeof vectors.cases[number]["prices"]) =>
  ({ ...decimals, assetE8: BigInt(assetE8), stableE8: BigInt(stableE8) });
const fillsFrom = (fills: readonly { side: string; paid: string; got: string; at?: number }[]): BasisFill[] =>
  fills.map(({ side, paid, got, at }) => ({ side: side as BasisFill["side"], paid: BigInt(paid), got: BigInt(got),
    at: at === undefined ? undefined : BigInt(at) }));

it.each(vectors.cases)("matches cost-basis vector $name", ({ fills, prices, upPct, sellSharePct, expect: expected, error }) => {
  const run = () => {
    const position = computePosition(fillsFrom(fills));
    return { ...position, ...evaluatePosition(position, pricesFrom(prices), BigInt(upPct)),
      sellAmount: sellAmount(position.units, BigInt(sellSharePct)) };
  };
  if (error) expect(run).toThrow(expect.objectContaining({ code: error }));
  else expect(run()).toEqual(Object.fromEntries(Object.entries(expected!).map(([key, value]) =>
    [key, typeof value === "boolean" ? value : BigInt(value)])));
});

it.each(vectors.sellGrant)("matches sell sizing vector $name", ({ buyBudget, prices, expect: expected }) => {
  expect(sellGrantLimits(BigInt(buyBudget), pricesFrom(prices))).toEqual({
    maxAmountPerTrade: BigInt(expected.maxAmountPerTrade), totalBudget: BigInt(expected.totalBudget),
  });
});

it.each(vectors.exit)("matches exit vector $name", ({ fills, sellSharePct, resetAt, expect: expected }) => {
  expect(exitOf(fillsFrom(fills), BigInt(sellSharePct), BigInt(resetAt ?? 0))).toMatchObject({
    open: expected.open, target: BigInt(expected.target), sold: BigInt(expected.sold), remaining: BigInt(expected.remaining),
  });
});

it.each(vectors.fingerprint)("matches fingerprint vector $name", ({ txHashes, expect: expected }) => {
  expect(fillFingerprint(txHashes as Hex[])).toBe(expected);
});
