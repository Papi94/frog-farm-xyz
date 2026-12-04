import type { Hex } from "viem";
import { art, type ArtAsset } from "@/art/manifest";
import type { ChainConfig } from "@/config/chains";
import { SettingsOwnerCheckRetryError, type CurrentFarmhandSettings } from "@/farmhands/settings/current";
import type { FarmhandSettings } from "@/farmhands/settings/validation";
import type { GrantView, VaultState } from "./chainReads";
import { errorMessage } from "./hooks";
import { grantStatus } from "./policy";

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
  | { status: "expired"; expiredCount: number }
  | { status: "none" };

/**
 * Derives a vault's hosted Farmhand strictly from BOTH verified current settings AND live grants.
 * When all hosted grants have been revoked, returns `{ status: "stopped" }` with NO Farmhand name
 * so stale settings never leave an old Farmhand name behind after a revoke.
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

  const activeGrants = hostedGrants.filter((g) => grantStatus(g, state.nowSeconds) === "active");
  if (activeGrants.length > 0) {
    return {
      status: "active",
      identity: resolveHostedFarmhand(settingsState, pose),
      activeGrants,
    };
  }

  const revokedCount = hostedGrants.filter((g) => g.revoked).length;
  if (revokedCount > 0) {
    return { status: "stopped", revokedCount };
  }

  return { status: "expired", expiredCount: hostedGrants.length };
}
