import { describe, expect, it } from "vitest";
import type { Hex } from "viem";
import type { SummaryMoney } from "@/components/money/types";
import { fillFingerprint, type BasisFill } from "@/farmhands/costbasis/costbasis";
import vectors from "../../../../../schemas/money/vectors.json";
import replay from "../../../../../schemas/money/summary-replay.json";
import { address, cashflows, readFacts } from "./facts";
import { recomputePlanBook, verifyMoney, type MoneySummary } from "./verify";

type Vector = typeof vectors.cases[number];

function fixture(entry: Vector): MoneySummary {
  const { input, want } = entry;
  if (!input.vault || !input.now || !input.tokens || !want.money) throw new Error("Missing money fixture");
  return { vault: input.vault, asOf: { block: 44_000_000, time: input.now }, money: want.money as SummaryMoney,
    plan: null, verification: { input, keptTokens: input.tokens.map((token) => token.address), plan: null } };
}

describe("Go money vectors", () => {
  it.each(vectors.cases)("$name", (entry) => {
    const { input, want } = entry;
    if (input.plan) {
      const { fills, assetE8, stableE8, assetDecimals, stableDecimals } = input.plan;
      const book = recomputePlanBook(fills.map(({ side, paid, got }): BasisFill => {
        if (side !== "buy" && side !== "sell") throw new Error("Unknown fixture side");
        return { side, paid: BigInt(paid), got: BigInt(got) };
      }), { assetDecimals, stableDecimals, assetE8: BigInt(assetE8), stableE8: BigInt(stableE8) });
      expect(want.result).toBeDefined();
      expect(want.book).toBeDefined();
      expect(book).toMatchObject(want.result!);
      expect(book).toMatchObject(want.book!);
      return;
    }
    const summary = fixture(entry);
    const vault = address(summary.vault);
    const flows = cashflows(vault, readFacts(input, vault)).map(({ amount, time, ...flow }) => ({
      ...flow, id: `tx:${flow.txHash}:${flow.logIndex}`, amountRaw: amount.toString(), time: time.toString(),
    }));
    expect(flows).toEqual(want.cashflows ?? []);
    const proof = verifyMoney(summary);
    expect(proof.fields.filter((field) => field.status !== "match")).toEqual([]);
    expect(proof.fields.length).toBeGreaterThan(0);
    expect(proof.status).toBe(summary.money.pricing.partial ? "unavailable" : "match");
  });
});

const swap = vectors.cases.find(({ name }) => name === "swap-output-not-deposit")!;

it("detects adjusted totals even when the reported USD fields still add up", () => {
  const summary = fixture(swap);
  summary.money = { ...summary.money, totalDepositedUsdE6: "501000000", netDepositedUsdE6: "501000000", gainLossUsdE6: "462572" };
  expect(verifyMoney(summary)).toMatchObject({ status: "mismatch", fields: expect.arrayContaining([
    { field: "money.netDepositedUsdE6", status: "mismatch", expected: "500000000", reported: "501000000" },
  ]) });
});

it("detects a changed Chainlink mark or token worth supplied by the summary", () => {
  const summary = fixture(swap);
  const [first, second] = summary.money.byToken;
  summary.money = { ...summary.money, byToken: [first, { ...second, priceE8: "1", worthTodayUsdE6: "0" }] };
  expect(verifyMoney(summary)).toMatchObject({ status: "mismatch", fields: expect.arrayContaining([
    { field: "money.byToken[1].priceE8", status: "mismatch", expected: "5297610000000", reported: "1" },
    { field: "money.byToken[1].worthTodayUsdE6", status: "mismatch", expected: "51462572", reported: "0" },
  ]) });
});

it("requires raw inputs anchored to the summary and decimal strings for chain amounts", () => {
  const summary = fixture(swap);
  expect(verifyMoney()).toEqual({ status: "unavailable", fields: [] });
  expect(verifyMoney({ ...summary, verification: undefined })).toEqual({ status: "unavailable", fields: [] });
  expect(verifyMoney({ ...summary, asOf: { ...summary.asOf, time: "100" } })).toEqual({ status: "unavailable", fields: [] });
  const malformed = { ...swap.input, balances: { [swap.input.tokens![0].address]: 450000000 } };
  expect(verifyMoney({ ...summary, verification: { input: malformed, keptTokens: swap.input.tokens!.map((token) => token.address) } }))
    .toEqual({ status: "unavailable", fields: [] });
});

it("rebuilds a plan book from its grants' fills and compares its basis and fingerprint", () => {
  const summary = fixture(swap);
  const [stable, asset] = swap.input.tokens!;
  const [fill] = swap.input.events!;
  const fingerprint = fillFingerprint([fill.txHash as Hex]);
  const plan: NonNullable<MoneySummary["plan"]> = {
    planId: fill.txHash,
    grants: [{ grantId: "7", tokenIn: stable.address, tokenOut: asset.address }],
    assets: [{
      asset, stable, takeProfit: null, price: {
        assetE8: "5297610000000", stableE8: "100000000", roundId: "18446744073709551627", updatedAt: "1796388461",
      },
      book: {
        fills: 1, fingerprint, units: "97143", cost: "50000000", bought: "97143", sold: "0", realized: "0",
        avgCostE8: "5147051254336", basisE8: "5000000000", valueE8: "5146257282", upBps: "292",
        resultSinceHireUsdE6: "1462572", vaultHoldsRaw: "97143", oversell: false,
      },
    }],
  };
  summary.verification = { input: swap.input, keptTokens: [stable.address, asset.address],
    plan: { id: plan.planId, assets: [asset.address] } };
  summary.plan = plan;
  const proof = verifyMoney(summary);
  expect(proof.fields.filter((field) => field.status !== "match")).toEqual([]);
  expect(proof).toMatchObject({ status: "match", badgeLabel: "Matches the indexer's inputs" });
  expect(verifyMoney({ ...summary, plan: null }).status).toBe("mismatch");
  expect(verifyMoney({ ...summary, plan: { ...plan, assets: [] } }).status).toBe("mismatch");
  expect(verifyMoney({
    ...summary, plan: { ...plan, assets: [] },
    verification: { input: swap.input, keptTokens: [stable.address, asset.address], plan: { id: plan.planId, assets: [] } },
  }).status).toBe("unavailable");
  summary.plan = { ...plan, assets: [{ ...plan.assets[0], book: { ...plan.assets[0].book!, cost: "0" } }] };
  expect(verifyMoney(summary)).toMatchObject({ status: "mismatch", fields: expect.arrayContaining([
    { field: "plan.assets[0].book.cost", status: "mismatch", expected: "50000000", reported: "0" },
  ]) });
});


describe("seeded Go summary responses", () => {
  it.each([
    ["hosted", "match"],
    ["oversold", "unavailable"],
    ["overlap", "match"],
  ] as const)("%s", (name, status) => {
    const summary = replay[name] as unknown as MoneySummary;
    const proof = verifyMoney(summary);
    expect(proof.status).toBe(status);
    expect(proof.fields.filter((field) => field.status === "mismatch")).toEqual([]);
    expect(proof.fields).toEqual(expect.arrayContaining([
      expect.objectContaining({ field: "plan.id", status: "match" }),
      expect.objectContaining({ field: "plan.assets[0].asset.address", status: "match" }),
      expect.objectContaining({ field: "money.worthTodayUsdE6", status: "match" }),
      expect.objectContaining({
        field: name === "overlap" ? "plan.assets[0].book" : "plan.assets[0].book.resultSinceHireUsdE6",
        status: "match",
      }),
    ]));
  });
});
