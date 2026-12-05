"use client";

import type { Address } from "viem";
import type { ChainConfig } from "@/config/chains";
import { useCurrentFarmhandSettings } from "@/farmhands/settings/hooks";
import type { ActivityItem } from "@/lib/chainReads";
import { describeCurrentSettingsState, type CurrentSettingsViewState } from "@/lib/currentSettingsState";
import { Notice } from "./ui";

export function CurrentSettingsNotice({
  state,
  retrying = false,
  onRetry,
  context = "status",
}: {
  state: CurrentSettingsViewState;
  retrying?: boolean;
  onRetry?: () => void;
  context?: "hire" | "fine-print" | "status";
}) {
  if (state.kind === "none") return null;

  if (state.kind === "retry" || state.kind === "unavailable") {
    return (
      <Notice kind="warning">
        <div className="current-settings-retry">
          <span>{state.message}</span>
          {onRetry && (
            <>
              {" "}
              <button
                type="button"
                className="btn btn-secondary btn-small"
                disabled={retrying}
                onClick={onRetry}
              >
                {retrying ? "Checking…" : state.actionLabel}
              </button>
            </>
          )}
        </div>
      </Notice>
    );
  }

  if (context === "fine-print") {
    return (
      <Notice kind="info">
        <strong>Current verified on-chain settings:</strong> {state.farmhandName} ·{" "}
        <span className="mono">{state.rulebook}</span> · hash{" "}
        <span className="mono break">{state.settingsHash}</span>
      </Notice>
    );
  }

  // On the hire form the verified settings sit in Read the fine print, so the form itself stays free of rulebook codes.
  if (context === "hire") return null;

  return (
    <Notice kind="info">
      <strong>Current on-chain strategy settings:</strong> {state.farmhandName} ·{" "}
      <span className="mono">{state.rulebook}</span>.
    </Notice>
  );
}

/**
 * Self-contained reader for Farmhand status surfaces that have a selected vault address.
 * Renders nothing when no settings exist, shows verified settings when confirmed, and shows
 * an honest retry notice with a Try again button when Hedera's mirror node does not answer.
 */
export function VaultCurrentSettingsNotice({
  config,
  vault,
  activity,
  context = "status",
}: {
  config: ChainConfig;
  vault: Address;
  activity?: readonly ActivityItem[];
  context?: "hire" | "fine-print" | "status";
}) {
  const query = useCurrentFarmhandSettings(config, vault, { activity });
  const viewState = describeCurrentSettingsState(config, query);
  return (
    <CurrentSettingsNotice
      state={viewState}
      retrying={query.isFetching}
      onRetry={() => void query.refetch()}
      context={context}
    />
  );
}
