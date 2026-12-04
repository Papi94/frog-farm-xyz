import type { Address } from "viem";
import type { ArtAsset } from "@/art/manifest";
import { art } from "@/art/manifest";
import type { ChainConfig } from "@/config/chains";
import { describeActivity } from "./activityText";
import type { ActivityItem, TokenView, VaultState } from "./chainReads";
import { formatUsd } from "./fieldStatus";
import { formatDuration, formatRelative } from "./format";
import { grantStatus } from "./policy";
import { amountText, tokenMeta } from "./tokens";

export type StrategyId = "weathervane" | "trench-digger" | "balancer" | "custom";

export interface StrategyProfile {
  id: StrategyId;
  schemaId?: string;
  name: string;
  badge: string;
  tagline: string;
  howItDecides: string;
  markets: string;
  availability: string;
  activeArt: ArtAsset;
  restingArt: ArtAsset;
  isOutsideAgent?: boolean;
}

export const WEATHERVANE_STEPS = [
  {
    step: "1",
    title: "Fixed rules lead",
    body: "Hard rules decide which pairs, sizes, and windows are allowed before any signal is checked.",
  },
  {
    step: "2",
    title: "Published signal score",
    body: "Trend, volatility, exchange data, and news propose a direction. News can only make it hold back, never trade.",
  },
  {
    step: "3",
    title: "Decision model double-check",
    body: "An AI decision model can confirm or veto a proposed trade. It never starts a trade on its own.",
  },
  {
    step: "4",
    title: "Safeguards and on-chain floor",
    body: "Safeguards can park the Farmhand until you approve. Every swap must pass your vault limits and Chainlink price floor.",
  },
] as const;

export const STRATEGY_ROSTER: readonly StrategyProfile[] = [
  {
    id: "weathervane",
    schemaId: "weathervane.v1",
    name: "Weathervane",
    badge: "Main strategy",
    tagline: "Reads market signals, builds on pullbacks, and trims when heavy.",
    howItDecides: "Fixed rules lead. A published signal score proposes moves, news can only hold back, and a decision model confirms or vetoes.",
    markets: "Hedera: BTC and ETH. Base: BTC, ETH, and about 10 tokenized stocks later.",
    availability: "Permissions ready on live testnets. Hosted runner not active yet.",
    activeArt: art.weathervane,
    restingArt: art.weathervaneResting,
  },
  {
    id: "trench-digger",
    schemaId: "trench-digger.v1",
    name: "Trench Digger",
    badge: "Dip buyer",
    tagline: "Buys when the market drops past your trigger and never sells.",
    howItDecides: "Watches 24-hour drops, pullback from recent high, and dip below recent average using Coinbase data cross-checked against Chainlink. Holds if the two disagree by more than 2%.",
    markets: "Works on any whitelisted pair your vault permits.",
    availability: "Configurable on the hire page using schema trench-digger.v1.",
    activeArt: art.trenchDigger,
    restingArt: art.trenchDigger,
  },
  {
    id: "balancer",
    schemaId: "balancer.v1",
    name: "Balancer",
    badge: "50/50 mix",
    tagline: "Keeps a steady target mix across your basket and rarely trades.",
    howItDecides: "Rules only. Trims or adds only when holdings drift past your band, subject to your Chainlink floor.",
    markets: "Multi-asset baskets on Hedera and Base.",
    availability: "Configurable on the hire page using schema balancer.v1.",
    activeArt: art.balancer,
    restingArt: art.balancer,
  },
  {
    id: "custom",
    name: "Bring your own agent",
    badge: "Outside agent",
    tagline: "Grant a scoped permit to your own bot or trading agent.",
    howItDecides: "Not run by Frog Farm. Your vault still enforces every cap, rate limit, expiry, and Chainlink price floor on-chain.",
    markets: "Any whitelisted pair and enabled swap adapter on your vault.",
    availability: "Ready today. Paste your operator address when setting permissions.",
    activeArt: art.customAgentFarmhand,
    restingArt: art.customAgentFarmhand,
    isOutsideAgent: true,
  },
];

export type FarmhandLiveStatusCode =
  | "working"
  | "resting"
  | "waiting-window"
  | "blocked-price"
  | "parked"
  | "not-running"
  | "unhired";

export interface FarmhandLiveStatus {
  code: FarmhandLiveStatusCode;
  label: string;
  kind: "success" | "neutral" | "warning" | "danger" | "info";
  sentence: string;
  pose: "active" | "resting";
}

/**
 * Derives an honest live Farmhand status purely from on-chain vault state, real activity logs,
 * and chain configuration. Never invents running activity when no runner is active on testnet.
 */
export function deriveFarmhandStatus(input: {
  config: ChainConfig;
  state?: VaultState;
  activity?: readonly ActivityItem[];
}): FarmhandLiveStatus {
  const { config, state, activity = [] } = input;
  if (!state || state.grants.length === 0) {
    return {
      code: "unhired",
      label: "Available to hire",
      kind: "neutral",
      sentence: "No Farmhand has a permit on this vault yet.",
      pose: "resting",
    };
  }

  const activeGrants = state.grants.filter((g) => grantStatus(g, state.nowSeconds) === "active");
  if (activeGrants.length === 0) {
    const anyRevoked = state.grants.some((g) => g.revoked);
    return {
      code: "parked",
      label: anyRevoked ? "Parked" : "Expired",
      kind: anyRevoked ? "danger" : "warning",
      sentence: anyRevoked
        ? "Permissions were revoked on-chain. Waiting for you to grant fresh limits."
        : "Permissions expired on-chain. Waiting for you to renew.",
      pose: "resting",
    };
  }

  const enabledAdapter = activeGrants.some((g) =>
    state.adapters.some((a) => a.enabled && a.address.toLowerCase() === g.adapter.toLowerCase()),
  );
  if (!enabledAdapter) {
    return {
      code: "parked",
      label: "Parked",
      kind: "warning",
      sentence: "The swap adapter is switched off. Waiting for your go-ahead to resume.",
      pose: "resting",
    };
  }

  const allRateLimited = activeGrants.every((g) => g.remaining === 0n && g.windowResetsAt > state.nowSeconds);
  if (allRateLimited) {
    const nextReset = activeGrants.reduce(
      (min, g) => (g.windowResetsAt < min ? g.windowResetsAt : min),
      activeGrants[0].windowResetsAt,
    );
    return {
      code: "waiting-window",
      label: "Waiting for its window",
      kind: "info",
      sentence: `Used every allowed trade in this window. Resets ${formatRelative(nextReset, state.nowSeconds)}.`,
      pose: "resting",
    };
  }

  if (config.routeUnavailable) {
    return {
      code: "blocked-price",
      label: "Blocked by price check",
      kind: "warning",
      sentence: "The test pool price sits outside the vault's Chainlink floor, so trades stay blocked.",
      pose: "resting",
    };
  }

  const knownOperator = config.farmhandOperator?.toLowerCase();
  const usesHostedOperator = Boolean(
    knownOperator && activeGrants.some((g) => g.operator.toLowerCase() === knownOperator),
  );
  const swaps = activity.filter((item) => item.kind === "Executed");

  if (config.testnet && usesHostedOperator) {
    return {
      code: "not-running",
      label: "Not working yet",
      kind: "neutral",
      sentence: "Permissions are active on-chain. No hosted Farmhand runner is running on this testnet yet.",
      pose: "resting",
    };
  }

  if (swaps.length > 0) {
    return {
      code: "working",
      label: "Working",
      kind: "success",
      sentence: `Active on-chain with ${activeGrants.length} open ${activeGrants.length === 1 ? "permit" : "permits"} and ${swaps.length} recorded ${swaps.length === 1 ? "trade" : "trades"}.`,
      pose: "active",
    };
  }

  const win = activeGrants[0];
  return {
    code: "resting",
    label: "Resting",
    kind: "neutral",
    sentence: `Permitted for up to ${win.maxExecutionsPerWindow} trades per ${formatDuration(win.windowSeconds)}. Nothing to do right now, and that is normal.`,
    pose: "resting",
  };
}

export interface ChainPerformanceSummary {
  tradeCount: number;
  headline: string;
  detail: string;
  deltaUsd?: number;
}

function liveUnitUsd(token?: TokenView): number | undefined {
  if (!token || token.usdValue === undefined || token.balance === undefined || token.balance <= 0n || token.decimals === undefined) {
    return undefined;
  }
  const units = Number(token.balance) / 10 ** token.decimals;
  return units > 0 ? token.usdValue / units : undefined;
}

/**
 * Compares real on-chain Executed swap outputs against what holding the spent input tokens would be worth
 * right now, using only fresh live Chainlink USD prices from the vault state.
 */
export function deriveChainPerformance(input: {
  state?: VaultState;
  activity?: readonly ActivityItem[];
  config: ChainConfig;
}): ChainPerformanceSummary {
  const { state, activity = [], config } = input;
  const swaps = activity.filter((item) => item.kind === "Executed");
  if (!state || swaps.length === 0) {
    return {
      tradeCount: 0,
      headline: "No trades yet",
      detail: "Compares results against just holding once the first on-chain swap executes.",
    };
  }

  let spentUsd = 0;
  let receivedUsd = 0;
  let allPriced = true;

  for (const swap of swaps) {
    const tokenIn = typeof swap.args.tokenIn === "string" ? (swap.args.tokenIn as Address) : undefined;
    const tokenOut = typeof swap.args.tokenOut === "string" ? (swap.args.tokenOut as Address) : undefined;
    const amountIn = typeof swap.args.amountIn === "bigint" ? swap.args.amountIn : undefined;
    const amountOut = typeof swap.args.amountOut === "bigint" ? swap.args.amountOut : undefined;
    if (!tokenIn || !tokenOut || amountIn === undefined || amountOut === undefined) {
      allPriced = false;
      continue;
    }
    const inView = state.tokens.find((t) => t.address.toLowerCase() === tokenIn.toLowerCase());
    const outView = state.tokens.find((t) => t.address.toLowerCase() === tokenOut.toLowerCase());
    const inPrice = liveUnitUsd(inView);
    const outPrice = liveUnitUsd(outView);
    if (
      inPrice === undefined ||
      outPrice === undefined ||
      inView?.decimals === undefined ||
      outView?.decimals === undefined
    ) {
      allPriced = false;
      continue;
    }
    spentUsd += (Number(amountIn) / 10 ** inView.decimals) * inPrice;
    receivedUsd += (Number(amountOut) / 10 ** outView.decimals) * outPrice;
  }

  const latest = swaps[0];
  const latestIn = typeof latest.args.tokenIn === "string" ? tokenMeta(state, latest.args.tokenIn as Address, config) : undefined;
  const latestOut = typeof latest.args.tokenOut === "string" ? tokenMeta(state, latest.args.tokenOut as Address, config) : undefined;
  const latestSummary =
    latestIn && latestOut && typeof latest.args.amountIn === "bigint" && typeof latest.args.amountOut === "bigint"
      ? `Latest swap: ${amountText(latest.args.amountIn, latestIn)} to ${amountText(latest.args.amountOut, latestOut)}.`
      : `${swaps.length} on-chain ${swaps.length === 1 ? "swap" : "swaps"} recorded.`;

  if (allPriced && spentUsd > 0) {
    const delta = receivedUsd - spentUsd;
    const pct = (delta / spentUsd) * 100;
    const sign = delta >= 0 ? "+" : "-";
    return {
      tradeCount: swaps.length,
      headline: `${sign}${formatUsd(Math.abs(delta))} vs holding`,
      detail: `${swaps.length} ${swaps.length === 1 ? "trade" : "trades"} on-chain: ${formatUsd(receivedUsd)} received vs ${formatUsd(spentUsd)} spent, ${sign}${Math.abs(pct).toFixed(2)}%. ${latestSummary}`,
      deltaUsd: delta,
    };
  }

  return {
    tradeCount: swaps.length,
    headline: `${swaps.length} on-chain ${swaps.length === 1 ? "trade" : "trades"}`,
    detail: `${latestSummary} Live USD comparison appears when both Chainlink feeds are fresh.`,
  };
}

export function latestJournalEntry(input: {
  state?: VaultState;
  activity?: readonly ActivityItem[];
  config: ChainConfig;
}): { title: string; summary: string; block?: string } {
  const { state, activity = [], config } = input;
  const first = activity[0];
  if (!first) {
    return {
      title: "No journal entries yet",
      summary: "Every permission, trade, and revocation appears here straight from the chain.",
    };
  }
  const text = describeActivity(first, (addr) => tokenMeta(state, addr, config));
  return {
    title: text.title,
    summary: text.summary,
    block: first.blockNumber?.toString(),
  };
}
