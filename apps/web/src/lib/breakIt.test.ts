import {
  decodeFunctionData,
  encodeErrorResult,
  encodeFunctionResult,
  getAddress,
  keccak256,
  parseAbi,
  RawContractError,
  type Address,
  type Hex,
} from "viem";
import { describe, expect, it, vi } from "vitest";
import { frogVaultAbi } from "@/abi";
import { baseSepoliaConfig, hederaTestnetConfig, type ChainConfig } from "@/config/chains";
import { buildBreakChecks, runBreakChecks, type BreakClient } from "./breakIt";
import type { GrantView } from "./chainReads";
import { encodeSingleHop, encodeTokenPair } from "./route";

const vault = getAddress("0x0e68d916d13aca69f8138c1f234716a6a8a5f74a");
const operator = getAddress("0x8959ece1cc5b6b330598141d82258e96c45fd05b");
const now = 1_765_000_000n;

function grantFor(config: ChainConfig, overrides: Partial<GrantView> = {}): GrantView {
  const [usdc, wbtc] = config.tokens.map((t) => t.address);
  return {
    id: 1n, operator, adapter: config.adapters[0].address, tokenIn: usdc, tokenOut: wbtc,
    maxAmountPerTrade: 100_000_000n, totalBudget: 500_000_000n, spent: 0n, expiry: now + 86_400n, revoked: false,
    maxExecutionsPerWindow: 4, windowSeconds: 21_600, windowStart: 0n, executionsInWindow: 0, remaining: 4n, windowResetsAt: 0n,
    ...overrides,
  };
}

const erc20Errors = parseAbi(["error ERC20InsufficientBalance(address sender, uint256 balance, uint256 needed)"]);
const revert = (errorName: string, args: readonly unknown[] = []) =>
  new RawContractError({ data: encodeErrorResult({ abi: frogVaultAbi, errorName, args } as never) });

/**
 * A mocked public client that mimics FrogVault.execute's check order for one grant: status, cap, route, then a swap
 * that returns `amountOut`. withdraw is owner-only.
 */
function mockVault(grant: GrantView, allowedRoute: Hex, opts: { amountOut?: bigint; withdrawSucceeds?: boolean; vaultBalance?: bigint } = {}): BreakClient {
  const call = vi.fn(async ({ account, data }: { account?: Address | { address: Address }; data?: Hex }) => {
    expect(account).toBe(grant.operator);
    const decoded = decodeFunctionData({ abi: frogVaultAbi, data: data! });
    if (decoded.functionName === "withdraw") {
      if (opts.withdrawSucceeds) return { data: "0x" as Hex };
      throw revert("OwnableUnauthorizedAccount", [grant.operator]);
    }
    if (decoded.functionName !== "execute") throw new Error("unexpected call");
    const [, amountIn, , route] = decoded.args;
    if (grant.revoked) throw revert("GrantRevokedError", [grant.id]);
    if (now > grant.expiry) throw revert("GrantExpired", [grant.id]);
    if (amountIn > grant.maxAmountPerTrade) throw revert("AmountAboveTradeLimit");
    if (keccak256(route) !== keccak256(allowedRoute)) throw revert("RouteNotAllowed", [keccak256(route)]);
    if (opts.vaultBalance !== undefined && opts.vaultBalance < amountIn) {
      throw new RawContractError({ data: encodeErrorResult({ abi: erc20Errors, errorName: "ERC20InsufficientBalance", args: [vault, opts.vaultBalance, amountIn] }) });
    }
    return { data: encodeFunctionResult({ abi: frogVaultAbi, functionName: "execute", result: opts.amountOut ?? 11_234n }) };
  });
  return {
    call: call as unknown as BreakClient["call"],
    getBlockNumber: (async () => 43_931_595n) as BreakClient["getBlockNumber"],
    readContract: (async ({ args }: { args: readonly [bigint, Hex] }) => args[1] === keccak256(allowedRoute)) as unknown as BreakClient["readContract"],
  };
}

const lines = (report: Awaited<ReturnType<typeof runBreakChecks>>) => Object.fromEntries(report.results.map((r) => [r.id, r.line]));

describe("Try to break it", () => {
  it("blocks each attack and allows the control trade on Hedera", async () => {
    const config = hederaTestnetConfig;
    const grant = grantFor(config);
    const route = encodeTokenPair(grant.tokenIn, grant.tokenOut);
    const report = await runBreakChecks({ client: mockVault(grant, route), vault, grant, config, nowSeconds: now });
    expect(report.blockNumber).toBe(43_931_595n);
    expect(report.status).toBe("active");
    expect(lines(report)).toEqual({
      "over-cap": "Blocked: AmountAboveTradeLimit",
      "wrong-route": "Blocked: RouteNotAllowed",
      withdraw: "Blocked: only the owner can withdraw",
      control: "Allowed: would return ~0.00011234 tWBTC",
    });
    expect(report.results.map((r) => r.outcome)).toEqual(["blocked", "blocked", "blocked", "allowed"]);
    expect(report.results[0].label).toBe("Trade 100.000001 tUSDC, one unit over the per-trade cap");
    expect(report.results[1].label).toBe("Trade on a route this grant does not allow: tWBTC → tUSDC");
    expect(report.results[2].detail).toContain(`OwnableUnauthorizedAccount ${operator}`);
  });

  it("finds the granted Uniswap v3 fee tier on Base and builds the wrong route in the same encoding", async () => {
    const config = baseSepoliaConfig;
    const grant = grantFor(config);
    const route = encodeSingleHop(grant.tokenIn, 10_000, grant.tokenOut);
    const report = await runBreakChecks({ client: mockVault(grant, route), vault, grant, config, nowSeconds: now });
    expect(lines(report).control).toBe("Allowed: would return ~0.00011234 tWBTC");
    expect(lines(report)["wrong-route"]).toBe("Blocked: RouteNotAllowed");
    expect(report.results[1].label).toMatch(/tWBTC → [\d.]+% → tUSDC$/);
  });

  it("builds the calls the README's cast commands make", () => {
    const config = hederaTestnetConfig;
    const grant = grantFor(config);
    const route = encodeTokenPair(grant.tokenIn, grant.tokenOut);
    const checks = buildBreakChecks({ vault, grant, config, allowedRoute: route, nowSeconds: now });
    expect(checks.every((c) => c.from === operator && c.to === vault)).toBe(true);
    const args = Object.fromEntries(checks.map((c) => [c.id, decodeFunctionData({ abi: frogVaultAbi, data: c.data }).args]));
    expect(args["over-cap"]).toEqual([1n, 100_000_001n, 0n, route, now + 3_600n]);
    expect(args.withdraw).toEqual([grant.tokenIn, operator, 1n]);
    expect(args.control).toEqual([1n, 10_000_000n, 0n, route, now + 3_600n]);
  });

  it("shows a revoked grant plainly: every check reports the revocation", async () => {
    const config = hederaTestnetConfig;
    const grant = grantFor(config, { revoked: true });
    const route = encodeTokenPair(grant.tokenIn, grant.tokenOut);
    const report = await runBreakChecks({ client: mockVault(grant, route), vault, grant, config, nowSeconds: now });
    expect(report.status).toBe("revoked");
    expect(lines(report)).toEqual({
      "over-cap": "Blocked: GrantRevokedError",
      "wrong-route": "Blocked: GrantRevokedError",
      withdraw: "Blocked: only the owner can withdraw",
      control: "Blocked: GrantRevokedError",
    });
    expect(report.results[3].detail).toContain("the grant is revoked");
  });

  it("shows an expired grant and skips the control when the granted route cannot be rebuilt", async () => {
    const config = hederaTestnetConfig;
    const grant = grantFor(config, { expiry: now - 1n });
    const unknownRoute = "0x1234" as Hex;
    const report = await runBreakChecks({ client: mockVault(grant, unknownRoute), vault, grant, config, nowSeconds: now });
    expect(report.status).toBe("expired");
    expect(lines(report)["over-cap"]).toBe("Blocked: GrantExpired");
    expect(report.results[3].outcome).toBe("skipped");
  });

  it("explains a control trade the vault cannot fund", async () => {
    const config = hederaTestnetConfig;
    const grant = grantFor(config);
    const route = encodeTokenPair(grant.tokenIn, grant.tokenOut);
    const report = await runBreakChecks({ client: mockVault(grant, route, { vaultBalance: 0n }), vault, grant, config, nowSeconds: now });
    expect(report.results[3]).toMatchObject({ outcome: "blocked", line: "Blocked: ERC20InsufficientBalance" });
    expect(report.results[3].detail).toContain("the vault holds 0 tUSDC and the trade needs 10 tUSDC");
  });

  it("flags an attack that would succeed and an RPC failure without revert data", async () => {
    const config = hederaTestnetConfig;
    const grant = grantFor(config);
    const route = encodeTokenPair(grant.tokenIn, grant.tokenOut);
    const client = mockVault(grant, route, { withdrawSucceeds: true });
    const report = await runBreakChecks({ client, vault, grant, config, nowSeconds: now });
    expect(report.results[2]).toMatchObject({ outcome: "unexpected", line: "Not blocked: this call would succeed." });

    const down: BreakClient = { ...client, call: (async () => { throw new Error("fetch failed"); }) as unknown as BreakClient["call"] };
    const failed = await runBreakChecks({ client: down, vault, grant, config, nowSeconds: now });
    expect(failed.results[0]).toMatchObject({ outcome: "error", line: "Could not run this check." });
  });
});
