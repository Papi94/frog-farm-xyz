import type { TokenProtectionReview } from "../vaultSafety";
import { parseUnits, zeroAddress } from "viem";
import manifest from "../../../public/agents/v1/manifest.json";
import { DEFAULT_SPREAD_BPS, type ChainConfig } from "@/config/chains";
import { PERMIT_PRESETS } from "../permit";
import { classifyCheckOff, isMainnet, oracleOptionalGuards, priceBound, type PriceBound } from "../priceCheck";
import { encodeSingleHop, encodeTokenPair, routeHash, V3_FEE_TIERS } from "../route";
import { same } from "../reports/envelopes";
import { exceedsDefaultRate, type TokenSettingInput } from "../vaultCalls";
import type { VerificationCode, GrantFields } from "./bundle";
import type { GrantState, ProposalState } from "./stateHash";

export type Risk = "Routine" | "Check carefully" | "Dangerous";
export type BlockCode = VerificationCode
  | "unsupported-deployment" | "vault-mismatch" | "unverified-vault" | "owner-mismatch"
  | "operator-is-owner" | "operator-is-vault" | "operator-is-house" | "operator-has-code"
  | "grant-operator-mismatch" | "replace-required" | "state-unavailable"
  | "adapter-not-reviewed" | "adapter-disabled" | "token-not-reviewed" | "oracle-policy"
  | "route-not-reviewed" | "grant-expired" | "invalid-tightening" | "simulation-failed" | "unbounded-price"
  | "oracle-check-required" | "grants-will-be-invalidated" | "grant-invalidation-review-unavailable"
  | "agent-adapter-disabled" | "agent-adapter-checks" | "agent-adapter-changed" | "agent-adapter-price";

export type Blocked = { risk: "Blocked"; code: BlockCode; activeGrantIds?: bigint[]; protectionReview?: TokenProtectionReview; transaction?: never };
export function blocked(code: BlockCode): Blocked {
  return { risk: "Blocked", code };
}

const MAX_GRANT_TERM = 14n * 24n * 3600n;

export function pinnedDeployment(chainId: number) {
  const deployment = manifest.chains[String(chainId) as keyof typeof manifest.chains];
  return deployment && "houseOperators" in deployment && deployment.testnet ? deployment : undefined;
}

type Deployment = NonNullable<ReturnType<typeof pinnedDeployment>>;

function reviewedRoutes(grant: GrantFields, adapter: Deployment["adapters"][number], config: ChainConfig) {
  const { tokenIn, tokenOut } = grant;
  if (adapter.routeEncoding === "token-pair") return [routeHash(encodeTokenPair(tokenIn, tokenOut))];
  if (adapter.routeEncoding === "uniswap-v3-path") {
    const fees = new Set<number>(V3_FEE_TIERS);
    for (const pool of config.uniswapV3?.pools ?? []) {
      if ((same(pool.token0, tokenIn) && same(pool.token1, tokenOut)) ||
          (same(pool.token0, tokenOut) && same(pool.token1, tokenIn))) fees.add(pool.fee);
    }
    return [...fees].map((fee) => routeHash(encodeSingleHop(tokenIn, fee, tokenOut)));
  }
  return [];
}

const isStable = (symbol: string) => symbol === "USDC" || symbol === "tUSDC";

export function grantSetup(
  grant: GrantFields, state: ProposalState, config: ChainConfig, deployment: Deployment, allowSetup: boolean,
): Blocked | { tokens: TokenSettingInput[]; enableAdapter: boolean; input: { symbol: string; decimals: number }; output: { symbol: string; decimals: number }; adapter: { name: string; address: string }; priceBound: PriceBound } {
  const adapter = deployment.adapters.find((item) => item.tier === 0 && same(item.address, grant.adapter));
  if (!adapter) return blocked("adapter-not-reviewed");
  const allowedRoutes = new Set(reviewedRoutes(grant, adapter, config));
  if (!grant.routeHashes.every((hash) => allowedRoutes.has(hash))) return blocked("route-not-reviewed");
  const enableAdapter = !state.adapters[0].enabled;
  if (enableAdapter && !allowSetup) return blocked("adapter-disabled");

  const tokens: TokenSettingInput[] = [];
  let checkOff = false;
  const pinnedTokens = Object.entries(deployment.tokens);
  const input = pinnedTokens.find(([, item]) => same(item.address, grant.tokenIn));
  const output = pinnedTokens.find(([, item]) => same(item.address, grant.tokenOut));
  if (!input || !output || isStable(input[0]) === isStable(output[0])) return blocked("token-not-reviewed");
  for (const [index, onChain] of state.tokens.entries()) {
    const [, item] = index === 0 ? input : output;
    if (!item.feed || same(item.feed, zeroAddress)) return blocked("oracle-policy");
    const maxSpreadBps = Math.min(DEFAULT_SPREAD_BPS, item.maxSpreadBps ?? DEFAULT_SPREAD_BPS);
    if (onChain.allowed && onChain.oracleCheckDisabled) {
      // The owner turned this token's price check off. That is bounded on-chain only through a guarded adapter;
      // through a plain one it is unbounded-price: blocked on mainnets, and a Dangerous review on testnets.
      checkOff = true;
      continue;
    }
    if (onChain.allowed) {
      if (!same(onChain.feed, item.feed) || onChain.maxSpreadBps > maxSpreadBps ||
          onChain.maxStaleness === 0 || (item.maxStaleness !== null && onChain.maxStaleness > item.maxStaleness)) {
        return blocked("oracle-policy");
      }
    } else {
      if (!allowSetup || !item.maxStaleness || item.maxSpreadBps === null) return blocked("oracle-policy");
      tokens.push({ token: onChain.token, config: {
        allowed: true, oracleCheckDisabled: false, feed: item.feed as TokenSettingInput["config"]["feed"],
        maxSpreadBps, maxStaleness: item.maxStaleness,
      } });
    }
  }
  // A production-profile guard (oracleRequired true) refuses every swap while a token's check is off: blocked on any chain.
  if (checkOff && classifyCheckOff(grant.adapter, config.guardedAdapters) === "oracle-check-required") return blocked("oracle-check-required");
  const bound = priceBound(!checkOff, grant.adapter, oracleOptionalGuards(config));
  if (bound === "unbounded" && isMainnet(config.id)) return blocked("unbounded-price");
  return { tokens, enableAdapter, adapter, priceBound: bound,
    input: { symbol: input[0], decimals: input[1].decimals },
    output: { symbol: output[0], decimals: output[1].decimals },
  };
}

/** Compare changes with what remains on the old grants, rather than what was originally approved. */
export function classifyGrant(
  grant: GrantFields, previous: readonly GrantState[], now: bigint, input: { symbol: string; decimals: number },
  keepsRoutes: boolean,
): Risk {
  const longTerm = grant.expiry - now > MAX_GRANT_TERM;
  const fast = exceedsDefaultRate(grant.maxExecutionsPerWindow, grant.windowSeconds);
  if (previous.length === 0) {
    const stable = isStable(input.symbol);
    const [trade, budget] = PERMIT_PRESETS.Careful.buy;
    const aboveCareful = !stable || grant.maxAmountPerTrade > parseUnits(trade, input.decimals) ||
      grant.totalBudget > parseUnits(budget, input.decimals);
    return longTerm || fast || aboveCareful ? "Dangerous" : "Check carefully";
  }

  if (previous.some((old) => !same(old.tokenIn, grant.tokenIn) || !same(old.tokenOut, grant.tokenOut) ||
      !same(old.adapter, grant.adapter))) return "Dangerous";
  const remaining = previous.reduce((sum, old) => sum + (old.totalBudget > old.spent ? old.totalBudget - old.spent : 0n), 0n);
  const narrows = keepsRoutes && grant.totalBudget <= remaining && previous.every((old) =>
    !old.revoked && !old.invalidated && now <= old.expiry && grant.maxAmountPerTrade <= old.maxAmountPerTrade &&
    grant.expiry <= old.expiry && grant.maxExecutionsPerWindow <= old.maxExecutionsPerWindow &&
    grant.windowSeconds >= old.windowSeconds);
  if (narrows) return "Routine";
  const quadruples = grant.totalBudget > remaining && grant.totalBudget >= 4n * remaining;
  return longTerm || fast || quadruples ? "Dangerous" : "Check carefully";
}
