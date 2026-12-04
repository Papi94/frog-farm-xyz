import { expect, it, vi } from "vitest";
import type { BuiltGrant } from "@/farmhands/stockTrader";
import { checkRouteAvailability, routeAvailabilityText, withRouteDeadline } from "./routeAvailability";

const input = "0x1111111111111111111111111111111111111111";
const output = "0x2222222222222222222222222222222222222222";
const grant: BuiltGrant = {
  side: "sell", route: "0x", encoding: "uniswap-v3-path",
  params: {
    operator: input, adapter: output, tokenIn: input, tokenOut: output, maxAmountPerTrade: 1_000n, totalBudget: 3_000n,
    maxExecutionsPerWindow: 4, windowSeconds: 21_600, expiry: 100_000n, routeHashes: [],
  },
};

it("compares exact raw cap and small sell amounts against their own floors", async () => {
  const quote = vi.fn().mockResolvedValueOnce(620n).mockResolvedValueOnce(50n);
  const floor = vi.fn().mockResolvedValueOnce({ oracleChecked: true, floor: 1_000n }).mockResolvedValueOnce({ oracleChecked: true, floor: 20n });
  const result = await checkRouteAvailability(grant, quote, floor, 10n);
  expect(quote.mock.calls).toEqual([[1_000n], [10n]]);
  expect(floor.mock.calls).toEqual(quote.mock.calls);
  expect(result).toMatchObject({ cap: { kind: "blocked", quote: 620n, floor: 1_000n }, small: { kind: "passes", input: 10n } });
  expect(routeAvailabilityText(result, { symbol: "WETH", decimals: 3 }, { symbol: "USDC", decimals: 3 }))
    .toContain("small size passed at 0.01 WETH. Price Guard blocks the 1 WETH cap right now (quote 0.62 USDC < floor 1 USDC)");
});

it("flags blocked buys, reports unavailable RPCs and does not treat oracle opt-out as a pass", async () => {
  const buy = { ...grant, side: "buy" as const };
  const quote = vi.fn().mockResolvedValue(2n);
  const floor = vi.fn().mockResolvedValue({ oracleChecked: true, floor: 3n });
  expect(await checkRouteAvailability(buy, quote, floor, 10n)).toMatchObject({ cap: { kind: "blocked" }, small: undefined });
  expect(quote).toHaveBeenCalledTimes(1);
  floor.mockResolvedValue({ oracleChecked: false, floor: 0n });
  expect(await checkRouteAvailability(buy, quote, floor)).toMatchObject({ cap: { kind: "unprotected" } });
  quote.mockRejectedValue(new Error("No pool"));
  expect(await checkRouteAvailability(buy, quote, floor)).toMatchObject({ cap: { kind: "unavailable" } });
});

it("ends a hung read at the configured deadline", async () => {
  vi.useFakeTimers();
  try {
    const pending = withRouteDeadline(new Promise<string>(() => {}), () => "unavailable", 50);
    await vi.advanceTimersByTimeAsync(50);
    await expect(pending).resolves.toBe("unavailable");
  } finally {
    vi.useRealTimers();
  }
});
