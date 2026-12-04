import { describe, expect, it } from "vitest";
import vectors from "../../../../../schemas/byo/tighten-vectors.json";
import type { GrantFields } from "./bundle";
import { tighten } from "./proposal";

type WireGrant = (typeof vectors)["proposed"];

function fields(g: WireGrant): GrantFields {
  return {
    adapter: g.adapter, tokenIn: g.tokenIn, tokenOut: g.tokenOut,
    maxAmountPerTrade: BigInt(g.maxAmountPerTrade), totalBudget: BigInt(g.totalBudget), expiry: BigInt(g.expiry),
    maxExecutionsPerWindow: g.maxExecutionsPerWindow, windowSeconds: g.windowSeconds, routeHashes: g.routeHashes,
  } as GrantFields;
}

// The indexer's byo.Tightens (backend/internal/byo/tighten.go) runs the same cases. A built grant matches exactly
// when tightening the proposed grant to its limits reproduces it.
describe("schemas/byo/tighten-vectors.json", () => {
  const proposed = fields(vectors.proposed);
  it("has matching and refused cases", () => {
    expect(vectors.cases.some((c) => c.match)).toBe(true);
    expect(vectors.cases.some((c) => !c.match)).toBe(true);
  });
  for (const c of vectors.cases) {
    it(c.name, () => {
      const built = fields(c.built as WireGrant);
      const { maxAmountPerTrade, totalBudget, expiry, maxExecutionsPerWindow, windowSeconds } = built;
      const out = tighten(proposed, { maxAmountPerTrade, totalBudget, expiry, maxExecutionsPerWindow, windowSeconds });
      expect(out !== undefined && JSON.stringify(out, (_, v) => typeof v === "bigint" ? v.toString() : v) ===
        JSON.stringify(built, (_, v) => typeof v === "bigint" ? v.toString() : v)).toBe(c.match);
    });
  }
});
