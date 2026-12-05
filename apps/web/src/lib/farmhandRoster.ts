import type { Address } from "viem";
import manifest from "../../public/agents/v1/manifest.json";
import type { ArtAsset } from "@/art/manifest";
import { art } from "@/art/manifest";
import { getChainConfig, type ChainConfig } from "@/config/chains";
import { BYO_RELEASE_SIGNED } from "@/config/repo";
import { describeActivity } from "./activityText";
import type { ActivityItem, TokenView, VaultState } from "./chainReads";
import { classifyEndedGrants, formatPlanEnded } from "./currentSettingsState";
import { formatUsd } from "./fieldStatus";
import { formatDuration, formatRelative } from "./format";
import { isLivePermit } from "./policy";
import { amountText, tokenMeta } from "./tokens";

export type StrategyId = "weathervane" | "trench-digger" | "blue-chip" | "custom";

export interface StrategyProfile {
  id: StrategyId;
  schemaId?: string;
  name: string;
  badge: string;
  tagline: string;
  howItDecides: string;
  riskLine: string;
  markets: string;
  availability: string;
  activeArt: ArtAsset;
  restingArt: ArtAsset;
  isOutsideAgent?: boolean;
  comingLater?: boolean;
}

export const WEATHERVANE_STEPS = [
  {
    step: "1",
    title: "Fixed rules lead",
    body: "Hard rules decide which pairs, sizes, and windows are allowed before any signal is checked.",
  },
  {
    step: "2",
    title: "50-day trend and News Gate",
    body: "Holds 60% in the asset more than 3% above its 50-day average, moves to cash more than 3% below, and holds steady in between. News Gate pauses new buys around Fed and CPI announcements, during a USDC depeg, and for 72 hours after major crypto shocks.",
  },
  {
    step: "3",
    title: "Decision model double-check",
    body: "A decision model can veto a proposed buy; it never starts a trade or reviews a sell.",
  },
  {
    step: "4",
    title: "Safeguards and on-chain floor",
    body: "Safeguards can park the Farmhand until you approve. Every swap must pass your vault limits and Chainlink price floor.",
  },
] as const;

/** Shared roster and docs copy for the hosted Farmhands, true on both testnets where the hosted runner is live. */
export const HOSTED_FARMHAND_AVAILABILITY =
  "Live on Hedera testnet and Base Sepolia. The hosted runner checks each hired vault every 5 minutes.";
export const BLUE_CHIP_AVAILABILITY = "Base mainnet only, coming later";
export const BYO_AVAILABILITY = byoAvailabilitySummary(BYO_RELEASE_SIGNED);

export function byoAvailabilitySummary(signed: boolean = BYO_RELEASE_SIGNED): string {
  return signed
    ? "Live on Hedera testnet and Base Sepolia. Your agent trades only inside the limits you sign."
    : "Pairing and practice live on Hedera testnet and Base Sepolia. Live trading opens with the signed release.";
}

export interface ByoChainAvailability {
  status: "live" | "live-limited" | "not-deployed";
  canPair: boolean;
  liveTrading: boolean;
  stageLabel: string;
  shortLabel: string;
  ctaLabel: string;
  badgeLabel: string;
  badgeKind: "success" | "info" | "warning" | "neutral";
  detail: string;
}

/**
 * Single-source BYO availability derived directly from the pinned agent manifest:
 * - Hedera testnet (296) and Base Sepolia (84532): pairing and practice until signed, live trading once signed.
 * - Mainnets and unlisted chains: not deployed yet.
 */
export function byoChainAvailability(
  chainId: number,
  chainName?: string,
  signed: boolean = BYO_RELEASE_SIGNED,
): ByoChainAvailability {
  const entry = (
    manifest.chains as Record<string, { name: string; status: string; testnet: boolean } | undefined>
  )[String(chainId)];
  const label = chainName ?? getChainConfig(chainId)?.name ?? entry?.name ?? `chain ${chainId}`;
  if (entry?.status === "live") {
    if (signed) {
      return {
        status: "live",
        canPair: true,
        liveTrading: true,
        stageLabel: `Pair on ${label}`,
        shortLabel: `Ready on ${label}`,
        ctaLabel: "Connect your agent",
        badgeLabel: `Live on ${label}`,
        badgeKind: "success",
        detail: `Pairing, trading, and signed check-ins are live on ${label}.`,
      };
    }
    return {
      status: "live",
      canPair: true,
      liveTrading: false,
      stageLabel: `Practice on ${label}`,
      shortLabel: `Practice on ${label}`,
      ctaLabel: "Connect your agent",
      badgeLabel: `Practice on ${label}`,
      badgeKind: "info",
      detail: `Pairing and practice live on ${label}. Live trading opens with the signed release.`,
    };
  }
  if (entry?.status === "live-limited") {
    return {
      status: "live-limited",
      canPair: true,
      liveTrading: false,
      stageLabel: `Pairing and simulation on ${label}`,
      shortLabel: `Pairing on ${label}`,
      ctaLabel: "Pair for simulation",
      badgeLabel: "Pairing and simulation",
      badgeKind: "warning",
      detail: `Pairing and simulation work on ${label}; test pool prices often sit outside the Chainlink floor.`,
    };
  }
  return {
    status: "not-deployed",
    canPair: false,
    liveTrading: false,
    stageLabel: "Not deployed yet",
    shortLabel: "Not deployed yet",
    ctaLabel: "Not deployed yet",
    badgeLabel: "Not deployed yet",
    badgeKind: "neutral",
    detail: signed
      ? `Bring your own agent is not deployed on ${label} yet. Use Hedera testnet or Base Sepolia to pair and trade.`
      : `Bring your own agent is not deployed on ${label} yet. Use Hedera testnet or Base Sepolia for pairing and practice.`,
  };
}

/** Concise plain-language warning kept visible wherever a chain's test pool cannot clear the price check (e.g. Base Sepolia). */
export function routeUnavailableNotice(
  config: Pick<ChainConfig, "name" | "routeUnavailable">,
): string | undefined {
  if (!config.routeUnavailable) return undefined;
  return `Test prices on ${config.name} are off, so buy trades are blocked by the price check. Your Farmhand won't trade here.`;
}

/** Chain-aware availability sentence for the Hire screen so Base Sepolia never shows Hedera testnet copy. */
export function hostedAvailabilityForChain(
  config: Pick<ChainConfig, "id" | "name" | "testnet" | "routeUnavailable" | "hostedRunnerLive">,
): string {
  const blocked = routeUnavailableNotice(config);
  if (blocked) return blocked;
  if (config.hostedRunnerLive) return hostedRunnerLiveSentence(config.name);
  if (config.testnet) {
    return `Permissions are live on ${config.name}. Hosted Farmhands start trading once the runner is live.`;
  }
  return "";
}

/** Availability copy for a chain whose hosted Farmhand fleet is running. */
export function hostedRunnerLiveSentence(chainName: string): string {
  return `Permissions are live on ${chainName}. The hosted Farmhand runner is live and checks each hired vault every 5 minutes.`;
}

export type RegistryAvailability = "available" | "not-deployed" | "coming-soon" | "unavailable" | undefined;

export interface FarmhandAvailabilityDisplay {
  stageLabel: string;
  shortLabel: string;
  ctaLabel: string;
  badgeLabel: string;
  kind: "success" | "info";
  hireable: boolean;
}

/** Per-Farmhand availability copy so Blue Chip, Bring your own agent, and hosted Farmhands never share generic fallback labels. */
export function farmhandAvailabilityStatus(
  profile: StrategyProfile,
  registryAvailability: RegistryAvailability,
  chainName: string,
  chainId?: number,
): FarmhandAvailabilityDisplay {
  if (profile.id === "blue-chip") {
    return {
      stageLabel: BLUE_CHIP_AVAILABILITY,
      shortLabel: "Base mainnet later",
      ctaLabel: BLUE_CHIP_AVAILABILITY,
      badgeLabel: "Base mainnet later",
      kind: "info",
      hireable: false,
    };
  }
  if (profile.id === "custom") {
    const manifestStatus = chainId !== undefined ? byoChainAvailability(chainId, chainName) : undefined;
    if (
      registryAvailability === "not-deployed" ||
      registryAvailability === "unavailable" ||
      (manifestStatus && !manifestStatus.canPair)
    ) {
      return {
        stageLabel: "Not deployed yet",
        shortLabel: "Not deployed yet",
        ctaLabel: "Not deployed yet",
        badgeLabel: "Not deployed yet",
        kind: "info",
        hireable: false,
      };
    }
    if (manifestStatus?.status === "live-limited") {
      return {
        stageLabel: manifestStatus.stageLabel,
        shortLabel: manifestStatus.shortLabel,
        ctaLabel: manifestStatus.ctaLabel,
        badgeLabel: manifestStatus.badgeLabel,
        kind: "info",
        hireable: false,
      };
    }
    return {
      stageLabel: manifestStatus?.stageLabel ?? `Pair on ${chainName}`,
      shortLabel: manifestStatus?.shortLabel ?? `Ready on ${chainName}`,
      ctaLabel: manifestStatus?.ctaLabel ?? "Connect your agent",
      badgeLabel: manifestStatus?.liveTrading ? "Your own agent" : (manifestStatus?.badgeLabel ?? `Practice on ${chainName}`),
      kind: manifestStatus?.liveTrading ? "success" : "info",
      hireable: false,
    };
  }
  if (registryAvailability === "available") {
    return {
      stageLabel: `Permissions ready on ${chainName}`,
      shortLabel: `Ready on ${chainName}`,
      ctaLabel: `Permissions ready on ${chainName}`,
      badgeLabel: profile.badge,
      kind: "success",
      hireable: true,
    };
  }
  if (registryAvailability === "not-deployed") {
    return {
      stageLabel: `Not deployed on ${chainName}`,
      shortLabel: `Not deployed on ${chainName}`,
      ctaLabel: `Not deployed on ${chainName}`,
      badgeLabel: "Not deployed",
      kind: "info",
      hireable: false,
    };
  }
  return {
    stageLabel: `Unavailable on ${chainName}`,
    shortLabel: `Unavailable on ${chainName}`,
    ctaLabel: `Unavailable on ${chainName}`,
    badgeLabel: "Unavailable",
    kind: "info",
    hireable: false,
  };
}

export const STRATEGY_ROSTER: readonly StrategyProfile[] = [
  {
    id: "weathervane",
    schemaId: "weathervane.v3",
    name: "Weathervane",
    badge: "50-day trend",
    tagline: "Rides the 50-day trend. In the market when the trend is up, in cash when it breaks.",
    howItDecides: "Holds 60% in the asset more than 3% above its 50-day average, moves to cash more than 3% below, and holds steady in between. Pauses new buys at the News Gate around Fed and CPI announcements, USDC depegs, and for 72 hours after major crypto shocks.",
    riskLine: "Can get whipsawed in choppy sideways markets, and sitting in cash during a sudden bounce can trail simply holding.",
    markets: "Hedera testnet and Base Sepolia: tWBTC. Mainnet BTC and ETH later.",
    availability: HOSTED_FARMHAND_AVAILABILITY,
    activeArt: art.weathervane,
    restingArt: art.weathervaneResting,
  },
  {
    id: "trench-digger",
    schemaId: "trench-digger.v1",
    name: "Trench Digger",
    badge: "Dip buyer",
    tagline: "Buys dips in chunks. Hold, or take profit on your target.",
    howItDecides: "Watches dip triggers you set from the last 24 hours, a recent high, or a recent average, cross-checked against Chainlink. Holds what it buys by default, or takes profit at a gain target you choose. Pauses new buys around major news or shocks.",
    riskLine: "Keeps buying into deeper drops until your budget runs out. Losses can compound in a prolonged bear market, and take profit only runs if your bought position reaches your target.",
    markets: "Works on any whitelisted pair your vault permits.",
    availability: HOSTED_FARMHAND_AVAILABILITY,
    activeArt: art.trenchDigger,
    restingArt: art.trenchDigger,
  },
  {
    id: "blue-chip",
    name: "Blue Chip",
    badge: "Tokenized stocks",
    tagline: "Tokenized stocks specialist on Base mainnet, coming later.",
    howItDecides: "Planned for tokenized stocks on Base mainnet with market-hours awareness and an on-chain Chainlink price check on every swap.",
    riskLine: "Stock prices can gap overnight when markets are closed, and tokenized stock liquidity can thin out during sharp moves.",
    markets: "Tokenized stocks on Base mainnet, coming later.",
    availability: BLUE_CHIP_AVAILABILITY,
    activeArt: art.blueChipPepe,
    restingArt: art.blueChipPepe,
    comingLater: true,
  },
  {
    id: "custom",
    name: "Bring your own agent",
    badge: "Your own agent",
    tagline: "Pair OpenCode, Claude Code, or your own custom runner with on-chain limits.",
    howItDecides: "Connect your own agent through the hosted skill and local MCP server, or enter its operator wallet address directly. Your vault enforces every cap, rate limit, expiry, and Chainlink price check on-chain.",
    riskLine: "Not operated or audited by Frog Farm. Bugs in your own bot can spend up to the full permission budget you sign.",
    markets: "Any whitelisted pair and enabled swap adapter on your vault.",
    availability: BYO_AVAILABILITY,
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

  const activeGrants = state.grants.filter((g) => isLivePermit(g, state.nowSeconds));
  if (activeGrants.length === 0) {
    const ended = classifyEndedGrants(state.grants, state.nowSeconds);
    if (ended.kind === "expired") {
      const label = formatPlanEnded(ended.endedAt);
      return {
        code: "parked",
        label,
        kind: "warning",
        sentence: `${label}. No Farmhand is active on this vault.`,
        pose: "resting",
      };
    }
    return {
      code: "parked",
      label: "Stopped",
      kind: "danger",
      sentence: "Permissions were revoked on-chain. No Farmhand is active on this vault.",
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
      label: "Can't trade here",
      kind: "warning",
      sentence: routeUnavailableNotice(config)!,
      pose: "resting",
    };
  }

  const knownOperator = config.farmhandOperator?.toLowerCase();
  const usesHostedOperator = Boolean(
    knownOperator && activeGrants.some((g) => g.operator.toLowerCase() === knownOperator),
  );
  const swaps = activity.filter((item) => item.kind === "Executed");

  if (config.testnet && usesHostedOperator && !config.hostedRunnerLive) {
    return {
      code: "not-running",
      label: "Waiting to start",
      kind: "info",
      sentence: "Permissions are set on-chain. Hosted Farmhands start trading once the runner is live.",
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
    label: "Watching",
    kind: "info",
    sentence: `Permitted for up to ${win.maxExecutionsPerWindow} trades per ${formatDuration(win.windowSeconds)}. Watching for the next rule signal.`,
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
  if (!token) return undefined;
  if (token.unitUsd !== undefined && token.unitUsd > 0) return token.unitUsd;
  if (token.usdValue === undefined || token.balance === undefined || token.balance <= 0n || token.decimals === undefined) {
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
      title: "No activity entries yet",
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

export type LiveVaultPanelState =
  | { kind: "no-vault" }
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | {
      kind: "ready";
      activeGrantCount: number;
      hasPermits: boolean;
      liveStatus: FarmhandLiveStatus;
      latestActivity: { title: string; summary: string; error?: boolean };
      perf: { headline: string; detail: string };
      activityStatus: "loading" | "error" | "ready";
    };

/**
 * Pure state machine for the Farmhands live vault panel. Never derives "Available to hire",
 * "No trades yet", or "No activity entries yet" from missing, loading, or failed RPC reads.
 */
export function describeLiveVaultPanel(input: {
  config: ChainConfig;
  vault?: Address;
  state?: VaultState;
  statePending: boolean;
  stateError?: string;
  activity?: readonly ActivityItem[];
  activityPending: boolean;
  activityError?: string;
}): LiveVaultPanelState {
  const { config, vault, state, statePending, stateError, activity, activityPending, activityError } = input;
  if (!vault) return { kind: "no-vault" };
  if (!state) {
    if (stateError) return { kind: "error", message: stateError };
    if (statePending) return { kind: "loading" };
    return { kind: "loading" };
  }

  const activeGrantCount = state.grants.filter((g) => isLivePermit(g, state.nowSeconds)).length;
  const hasPermits = state.grants.length > 0;
  const activityStatus: "loading" | "error" | "ready" =
    activity !== undefined ? "ready" : activityError ? "error" : activityPending ? "loading" : "loading";

  let liveStatus = deriveFarmhandStatus({ config, state, activity: activity ?? [] });
  if (activityStatus !== "ready" && liveStatus.code === "resting") {
    liveStatus =
      activityStatus === "loading"
        ? {
            code: "resting",
            label: "Active permissions",
            kind: "info",
            sentence: "Permissions are active on-chain. Reading recent swap activity…",
            pose: "resting",
          }
        : {
            code: "resting",
            label: "Active permissions",
            kind: "warning",
            sentence: "Permissions are active on-chain, but recent swap activity could not be read.",
            pose: "resting",
          };
  }

  const latestActivity =
    activityStatus === "ready"
      ? latestJournalEntry({ config, state, activity })
      : activityStatus === "error"
        ? { title: "Could not read activity", summary: activityError ?? "Network read failed.", error: true }
        : { title: "Loading activity…", summary: "Reading recent on-chain vault events." };

  const perf =
    activityStatus === "ready"
      ? deriveChainPerformance({ config, state, activity })
      : activityStatus === "error"
        ? {
            headline: "Activity unavailable",
            detail: "Could not read on-chain swap history to compare against holding.",
          }
        : {
            headline: "Loading trade history…",
            detail: "Reading on-chain swaps before comparing against holding.",
          };

  return {
    kind: "ready",
    activeGrantCount,
    hasPermits,
    liveStatus,
    latestActivity,
    perf,
    activityStatus,
  };
}
