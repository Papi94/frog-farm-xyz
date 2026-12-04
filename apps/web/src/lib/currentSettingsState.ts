import type { Hex } from "viem";
import type { ChainConfig } from "@/config/chains";
import { SettingsOwnerCheckRetryError, type CurrentFarmhandSettings } from "@/farmhands/settings/current";
import type { FarmhandSettings } from "@/farmhands/settings/validation";
import { errorMessage } from "./hooks";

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
