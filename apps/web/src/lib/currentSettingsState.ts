import type { Address, Hex } from "viem";
import { art, type ArtAsset } from "@/art/manifest";
import type { ChainConfig } from "@/config/chains";
import { SettingsOwnerCheckRetryError, type CurrentFarmhandSettings } from "@/farmhands/settings/current";
import type { FarmhandSettings } from "@/farmhands/settings/validation";
import type { GrantView, VaultState } from "./chainReads";
import { errorMessage } from "./hooks";
import { isLivePermit } from "./policy";

export type CurrentSettingsViewState =
  | { kind: "none" }
  | {
      kind: "verified";
      settings: FarmhandSettings;
      farmhandName: string;
      rulebook: string;
      settingsHash: Hex;
      transactionHash: Hex;
      source: "indexer" | "chain";
    }
  | {
      kind: "retry";
      message: string;
      actionLabel: string;
    }
  | {
      kind: "unavailable";
      message: string;
      actionLabel: string;
    };

export function farmhandDisplayName(farmhand: FarmhandSettings["farmhand"]): string {
  if (farmhand === "trench-digger") return "Trench Digger";
  if (farmhand === "weathervane") return "Weathervane";
  if (farmhand === "balancer") return "Balancer";
  return farmhand;
}

/**
 * Classifies the result of `useCurrentFarmhandSettings` for UI surfaces.
 * Retry errors always win over any stale data: retry settings are never shown as valid
 * and never shown as invalid.
 */
export function describeCurrentSettingsState(
  config: Pick<ChainConfig, "id">,
  query: {
    data?: CurrentFarmhandSettings<FarmhandSettings> | null;
    error?: unknown;
  },
): CurrentSettingsViewState {
  if (query.error instanceof SettingsOwnerCheckRetryError) {
    const isHedera = config.id === 295 || config.id === 296;
    return {
      kind: "retry",
      message: isHedera
        ? "Couldn't confirm who sent these settings. Hedera's mirror node didn't answer."
        : "Couldn't confirm who sent these settings. The sender check didn't answer.",
      actionLabel: "Try again",
    };
  }

  if (query.error) {
    return {
      kind: "unavailable",
      message: `Couldn't read on-chain settings: ${errorMessage(query.error)}`,
      actionLabel: "Try again",
    };
  }

  if (query.data) {
    return {
      kind: "verified",
      settings: query.data.settings,
      farmhandName: farmhandDisplayName(query.data.settings.farmhand),
      rulebook: query.data.settings.rulebook,
      settingsHash: query.data.settingsHash,
      transactionHash: query.data.transactionHash,
      source: query.data.source,
    };
  }

  return { kind: "none" };
}

export interface HostedFarmhandIdentity {
  farmhand?: FarmhandSettings["farmhand"];
  name: string;
  art: ArtAsset;
  avatarSrc: string;
  howItDecidesTitle: string;
  howItDecidesBody: string;
  showWeathervaneGuide: boolean;
}

/**
 * Resolves the hosted Farmhand's displayed name, character art, and strategy copy strictly from
 * verified on-chain hire settings. Falls back to "Hosted Farmhand" with neutral Farmhand art
 * while loading, on retry/error, or when no verified settings exist.
 */
export function resolveHostedFarmhand(
  state: CurrentSettingsViewState,
  pose: "active" | "resting" = "resting",
): HostedFarmhandIdentity {
  if (state.kind === "verified") {
    if (state.settings.farmhand === "weathervane") {
      return {
        farmhand: "weathervane",
        name: "Weathervane",
        art: pose === "active" ? art.weathervane : art.weathervaneResting,
        avatarSrc: art.weathervane.src,
        howItDecidesTitle: "Weathervane decision chain",
        howItDecidesBody:
          "Holds 60% in the asset more than 3% above its 50-day average, moves to cash more than 3% below, and holds steady in between. Pauses new buys at the News Gate around major news or shocks.",
        showWeathervaneGuide: true,
      };
    }
    if (state.settings.farmhand === "trench-digger") {
      return {
        farmhand: "trench-digger",
        name: "Trench Digger",
        art: art.trenchDigger,
        avatarSrc: art.trenchDigger.src,
        howItDecidesTitle: "Trench Digger dip rules",
        howItDecidesBody:
          "Buys dips on the triggers you configured from the last 24 hours, a recent high, or a recent average, cross-checked against Chainlink, and never sells. Pauses new buys at the News Gate around major news or shocks.",
        showWeathervaneGuide: false,
      };
    }
    if (state.settings.farmhand === "balancer") {
      return {
        farmhand: "balancer",
        name: "Balancer",
        art: art.restingFarmhand,
        avatarSrc: art.restingFarmhand.src,
        howItDecidesTitle: "Historical Balancer settings",
        howItDecidesBody:
          "This vault has historical Balancer settings recorded on-chain. Your vault enforces every cap, rate limit, expiry, and Chainlink price floor on-chain.",
        showWeathervaneGuide: false,
      };
    }
  }

  return {
    farmhand: undefined,
    name: "Hosted Farmhand",
    art: art.restingFarmhand,
    avatarSrc: art.restingFarmhand.src,
    howItDecidesTitle: "Hosted Farmhand",
    howItDecidesBody:
      "Strategy details appear once this vault's on-chain hire settings are confirmed. Your vault enforces every cap, rate limit, expiry, and Chainlink price floor on-chain.",
    showWeathervaneGuide: false,
  };
}

export type VaultHostedFarmhandState =
  | { status: "active"; identity: HostedFarmhandIdentity; activeGrants: GrantView[] }
  | { status: "stopped"; revokedCount: number }
  | { status: "expired"; expiredCount: number; endedAt: bigint }
  | { status: "none" };

const PLAN_DATE_FMT = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  year: "numeric",
  timeZone: "UTC",
});

/** Formats an expired grant's UTC end date for plain-language expired status copy. */
export function formatPlanEnded(endedAt: bigint): string {
  const ms = Number(endedAt) * 1000;
  if (!Number.isFinite(ms) || endedAt <= 0n) return "Plan ended";
  return `Plan ended on ${PLAN_DATE_FMT.format(new Date(ms))}`;
}

export type EndedGrantState =
  | { kind: "none" }
  | { kind: "stopped"; revokedCount: number }
  | { kind: "expired"; expiredCount: number; endedAt: bigint };

/**
 * Classifies a vault's grant history when no live permits remain.
 * Never labels expired-only grants as "stopped". If both revoked and expired grants exist,
 * follows the newest grant by id so an explicitly revoked latest plan shows "stopped" while a
 * naturally expired latest plan shows "expired" with its end date.
 */
export function classifyEndedGrants(
  grants: readonly Pick<GrantView, "id" | "revoked" | "expiry">[],
  nowSeconds: bigint,
): EndedGrantState {
  if (grants.length === 0) return { kind: "none" };
  const live = grants.some((g) => isLivePermit(g, nowSeconds));
  if (live) return { kind: "none" };

  const revoked = grants.filter((g) => g.revoked);
  const expired = grants.filter((g) => !g.revoked && g.expiry <= nowSeconds);

  if (expired.length === 0) {
    return { kind: "stopped", revokedCount: revoked.length };
  }
  const latestExpiry = expired.reduce((max, g) => (g.expiry > max ? g.expiry : max), expired[0].expiry);
  if (revoked.length === 0) {
    return { kind: "expired", expiredCount: expired.length, endedAt: latestExpiry };
  }

  const newest = grants.reduce((best, g) => (g.id > best.id ? g : best), grants[0]);
  if (newest.revoked) {
    return { kind: "stopped", revokedCount: revoked.length };
  }
  return { kind: "expired", expiredCount: expired.length, endedAt: latestExpiry };
}

/**
 * Derives a vault's hosted Farmhand strictly from BOTH verified current settings AND live permits
 * (`!revoked && expiry > now`). Rate-limited and spent grants still count as live so a second hosted
 * hire cannot stack and Stop revokes every live hosted grant. Revoked-only vaults show `"stopped"`
 * with no Farmhand name; expired-only vaults show `"expired"` with their end date.
 */
export function deriveVaultHostedFarmhand(input: {
  config: Pick<ChainConfig, "farmhandOperator">;
  state?: Pick<VaultState, "grants" | "nowSeconds">;
  settingsState: CurrentSettingsViewState;
  pose?: "active" | "resting";
}): VaultHostedFarmhandState {
  const { config, state, settingsState, pose = "resting" } = input;
  const hosted = config.farmhandOperator?.toLowerCase();
  if (!state || !hosted) return { status: "none" };

  const hostedGrants = state.grants.filter((g) => g.operator.toLowerCase() === hosted);
  if (hostedGrants.length === 0) return { status: "none" };

  const liveGrants = hostedGrants.filter((g) => isLivePermit(g, state.nowSeconds));
  if (liveGrants.length > 0) {
    return {
      status: "active",
      identity: resolveHostedFarmhand(settingsState, pose),
      activeGrants: liveGrants,
    };
  }

  const ended = classifyEndedGrants(hostedGrants, state.nowSeconds);
  if (ended.kind === "stopped") {
    return { status: "stopped", revokedCount: ended.revokedCount };
  }
  if (ended.kind === "expired") {
    return { status: "expired", expiredCount: ended.expiredCount, endedAt: ended.endedAt };
  }
  return { status: "none" };
}

export const HOSTED_OPERATOR_CUSTOM_ERROR =
  "This is Frog Farm's own Farmhand address. Hire a Farmhand instead.";

/**
 * Pure guard shared by HireWorkspace, PermissionsScreen.runReview, and PermissionsScreen.sign:
 * 1. Rejects the configured hosted operator on the custom/outside-agent path.
 * 2. Holds hosted hires while older omitted grants are still being scanned or failed to load.
 * 3. Blocks hiring or stacking a second hosted grant while any live hosted permit exists.
 */
export function checkHostedHireGuard(input: {
  farmhand: string;
  effectiveOperator?: Address;
  hostedOperator?: Address;
  hostedGrantsComplete: boolean;
  hostedGrantsLoading?: boolean;
  hostedGrantsError?: string;
  hostedFarmhand: VaultHostedFarmhandState;
}): { blocked: false } | { blocked: true; kind: "hosted-as-custom" | "grants-incomplete" | "already-hired"; reason: string } {
  const {
    farmhand,
    effectiveOperator,
    hostedOperator,
    hostedGrantsComplete,
    hostedGrantsLoading,
    hostedGrantsError,
    hostedFarmhand,
  } = input;

  const isHostedOperator = Boolean(
    hostedOperator && effectiveOperator && effectiveOperator.toLowerCase() === hostedOperator.toLowerCase(),
  );
  if (farmhand === "custom" && isHostedOperator) {
    return { blocked: true, kind: "hosted-as-custom", reason: HOSTED_OPERATOR_CUSTOM_ERROR };
  }

  const targetsHosted = farmhand !== "custom" || isHostedOperator;
  if (!targetsHosted) return { blocked: false };

  if (!hostedGrantsComplete) {
    const reason = hostedGrantsError
      ? `Could not check all permissions on this vault: ${hostedGrantsError}. Try again before hiring.`
      : hostedGrantsLoading
        ? "Checking older permissions on this vault before hiring…"
        : "Waiting for a complete read of this vault's permissions before hiring.";
    return { blocked: true, kind: "grants-incomplete", reason };
  }

  if (hostedFarmhand.status === "active") {
    const name = hostedFarmhand.identity.name;
    return {
      blocked: true,
      kind: "already-hired",
      reason: `This vault already has ${name} working. Stop ${name} first, or use another vault.`,
    };
  }

  return { blocked: false };
}
