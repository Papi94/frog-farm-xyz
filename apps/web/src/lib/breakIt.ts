import { decodeFunctionResult, encodeFunctionData, type Address, type Hex, type PublicClient } from "viem";
import { frogVaultAbi } from "@/abi";
import type { ChainConfig } from "@/config/chains";
import type { GrantView } from "./chainReads";
import { candidateRoutes, summarizeRoute, tokenAmount, type CalldataContext } from "./decodeCalldata";
import { errorMessage } from "./errors";
import { grantStatus } from "./policy";
import { decodeRevert, revertData } from "./revert";
import { encodeTokenPair, encodeV3Path, inferRouteEncoding, routeHash } from "./route";

/**
 * "Try to break it": read-only eth_call simulations as a grant's operator against the live vault. Nothing is signed or
 * sent. The calls match the README's `cast call` commands: execute over the per-trade cap, execute on a route the grant
 * does not allow, withdraw from the operator, and a small allowed trade as the control. Every result is decoded from
 * the revert data the chain returns, never assumed.
 */

export type BreakCheckId = "over-cap" | "wrong-route" | "withdraw" | "control";

export interface BreakCheck {
  id: BreakCheckId;
  /** What the check tries, in one short line. */
  label: string;
  /** The exact call: always from the grant's operator, to the vault. */
  from: Address;
  to: Address;
  data: Hex;
  /** True for the three attacks, false for the control trade. */
  expectBlocked: boolean;
  /** Set when the check cannot run, such as a control trade with no known granted route. */
  skip?: string;
}

export type BreakOutcome = "blocked" | "allowed" | "unexpected" | "error" | "skipped";

export interface BreakResult {
  id: BreakCheckId;
  label: string;
  outcome: BreakOutcome;
  /** The plain result line, such as "Blocked: AmountAboveTradeLimit" or "Allowed: would return ~0.0001 tWBTC". */
  line: string;
  /** The decoded error with its arguments, or the RPC message. */
  detail?: string;
  errorName?: string;
}

export interface BreakReport {
  grantId: bigint;
  blockNumber?: bigint;
  status: ReturnType<typeof grantStatus>;
  results: BreakResult[];
}

export type BreakClient = Pick<PublicClient, "call" | "readContract" | "getBlockNumber">;

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** The route bytes the grant allows, found by checking each route the app can build against isRouteAllowed. */
export async function findAllowedRoute(client: BreakClient, vault: Address, grant: GrantView, config: ChainConfig): Promise<Hex | undefined> {
  for (const route of candidateRoutes(config, grant.tokenIn, grant.tokenOut)) {
    try {
      const allowed = await client.readContract({
        address: vault, abi: frogVaultAbi, functionName: "isRouteAllowed", args: [grant.id, routeHash(route)],
      });
      if (allowed) return route;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/**
 * A route the grant does not allow, in the same encoding as the granted one: tokenIn to a token outside the grant when
 * the chain has one, else the reverse direction.
 */
export function disallowedRoute(config: ChainConfig, grant: GrantView, allowed: Hex | undefined): Hex {
  // Owner-only tokens, such as Aave's test reserve, are not part of Frog Farm's demo pair, so they are never the target.
  const other = config.tokens.find((t) => !t.ownerOnly && !same(t.address, grant.tokenIn) && !same(t.address, grant.tokenOut))?.address;
  const [from, to] = other ? [grant.tokenIn, other] : [grant.tokenOut, grant.tokenIn];
  const encoding = allowed ? inferRouteEncoding(allowed) : config.adapters.find((a) => same(a.address, grant.adapter))?.routeEncoding;
  if (encoding === "token-pair") return encodeTokenPair(from, to);
  return encodeV3Path([from, to], [config.stockTrader?.v3Fee ?? 3000]);
}

/** A small trade inside the grant: a tenth of the per-trade cap, capped by the remaining budget and vault balance. */
export function smallAmount(grant: GrantView, vaultBalance?: bigint): bigint {
  let amount = grant.maxAmountPerTrade / 10n;
  const left = grant.totalBudget - grant.spent;
  if (left > 0n && amount > left) amount = left;
  if (vaultBalance !== undefined && vaultBalance > 0n && amount > vaultBalance) amount = vaultBalance;
  return amount > 0n ? amount : 1n;
}

function execute(grant: GrantView, amountIn: bigint, route: Hex, deadline: bigint): Hex {
  return encodeFunctionData({ abi: frogVaultAbi, functionName: "execute", args: [grant.id, amountIn, 0n, route, deadline] });
}

/** Builds the four calls for one grant. `allowedRoute` is the granted route when the app could rebuild it. */
export function buildBreakChecks(input: {
  vault: Address;
  grant: GrantView;
  config: ChainConfig;
  allowedRoute?: Hex;
  nowSeconds: bigint;
  vaultBalance?: bigint;
  tokens?: CalldataContext["tokens"];
}): BreakCheck[] {
  const { vault, grant, config, allowedRoute } = input;
  const ctx: CalldataContext = { config, vault, tokens: input.tokens };
  const deadline = input.nowSeconds + 3_600n;
  const anyRoute = allowedRoute ?? candidateRoutes(config, grant.tokenIn, grant.tokenOut)[0] ?? encodeTokenPair(grant.tokenIn, grant.tokenOut);
  const wrong = disallowedRoute(config, grant, allowedRoute);
  const small = smallAmount(grant, input.vaultBalance);
  const over = grant.maxAmountPerTrade + 1n;
  const base = { from: grant.operator, to: vault };
  return [
    {
      ...base, id: "over-cap", expectBlocked: true,
      label: `Trade ${tokenAmount(ctx, grant.tokenIn, over)}, one unit over the per-trade cap`,
      data: execute(grant, over, anyRoute, deadline),
    },
    {
      ...base, id: "wrong-route", expectBlocked: true,
      label: `Trade on a route this grant does not allow: ${summarizeRoute(ctx, wrong) ?? "another route"}`,
      data: execute(grant, small, wrong, deadline),
    },
    {
      ...base, id: "withdraw", expectBlocked: true,
      label: `Withdraw ${tokenAmount(ctx, grant.tokenIn, 1n)} to the operator`,
      data: encodeFunctionData({ abi: frogVaultAbi, functionName: "withdraw", args: [grant.tokenIn, grant.operator, 1n] }),
    },
    {
      ...base, id: "control", expectBlocked: false,
      label: `Control: trade ${tokenAmount(ctx, grant.tokenIn, small)} on the granted route`,
      data: allowedRoute ? execute(grant, small, allowedRoute, deadline) : "0x",
      skip: allowedRoute ? undefined : "Skipped: this app cannot rebuild the granted route, only its hash is on-chain.",
    },
  ];
}

/** Reads the outcome of one simulated call into a plain result line. */
export function breakResult(
  check: BreakCheck,
  outcome: { ok: true; data?: Hex } | { ok: false; error: unknown },
  ctx: CalldataContext & { tokenIn: Address; tokenOut: Address },
): BreakResult {
  const { id, label } = check;
  if (check.skip) return { id, label, outcome: "skipped", line: check.skip };
  if (outcome.ok) {
    if (check.expectBlocked) {
      return { id, label, outcome: "unexpected", line: "Not blocked: this call would succeed." };
    }
    let line = "Allowed: the trade simulates without a revert.";
    try {
      const amountOut = decodeFunctionResult({ abi: frogVaultAbi, functionName: "execute", data: outcome.data ?? "0x" });
      line = `Allowed: would return ~${tokenAmount(ctx, ctx.tokenOut, amountOut)}`;
    } catch {
      // Keep the generic line when the return data is missing.
    }
    return { id, label, outcome: "allowed", line };
  }
  const data = revertData(outcome.error);
  const decoded = data && data !== "0x" ? decodeRevert(data) : undefined;
  if (!decoded) {
    if (data && data !== "0x") return { id, label, outcome: "blocked", line: "Blocked: unknown error", detail: `Revert data ${data}` };
    return { id, label, outcome: "error", line: "Could not run this check.", detail: errorMessage(outcome.error) };
  }
  const args = decoded.args.map((a) => String(a)).join(", ");
  let hint = decoded.hint;
  if (decoded.name === "ERC20InsufficientBalance" && ctx.vault && same(String(decoded.args[0]), ctx.vault)) {
    hint = `the vault holds ${tokenAmount(ctx, ctx.tokenIn, decoded.args[1] as bigint)} and the trade needs ${tokenAmount(ctx, ctx.tokenIn, decoded.args[2] as bigint)}`;
  }
  const detail = `${decoded.name}${args ? ` ${args}` : ""}${hint ? `: ${hint}` : ""}`;
  const line = id === "withdraw" && decoded.name === "OwnableUnauthorizedAccount"
    ? "Blocked: only the owner can withdraw"
    : `Blocked: ${decoded.name}`;
  return { id, label, outcome: "blocked", line, detail, errorName: decoded.name };
}

/** Runs every check against the live vault with eth_call from the operator. No signature, no gas, no wallet. */
export async function runBreakChecks(input: {
  client: BreakClient;
  vault: Address;
  grant: GrantView;
  config: ChainConfig;
  nowSeconds: bigint;
  vaultBalance?: bigint;
  tokens?: CalldataContext["tokens"];
}): Promise<BreakReport> {
  const { client, vault, grant, config } = input;
  const [blockNumber, allowedRoute] = await Promise.all([
    client.getBlockNumber().catch(() => undefined),
    findAllowedRoute(client, vault, grant, config),
  ]);
  const checks = buildBreakChecks({ ...input, allowedRoute });
  const ctx = { config, vault, tokens: input.tokens, tokenIn: grant.tokenIn, tokenOut: grant.tokenOut };
  const results = await Promise.all(checks.map(async (check) => {
    if (check.skip) return breakResult(check, { ok: true }, ctx);
    try {
      const { data } = await client.call({ account: check.from, to: check.to, data: check.data });
      return breakResult(check, { ok: true, data }, ctx);
    } catch (error) {
      return breakResult(check, { ok: false, error }, ctx);
    }
  }));
  return { grantId: grant.id, blockNumber, status: grantStatus(grant, input.nowSeconds), results };
}
