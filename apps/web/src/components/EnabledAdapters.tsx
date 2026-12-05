"use client";

import { useQueries, useQuery } from "@tanstack/react-query";
import type { Address } from "viem";
import { usePublicClient } from "wagmi";
import { Icon } from "@/components/icons";
import { AddressText, explorerUrl, Kv, Notice, Status, type StatusKind } from "@/components/ui";
import type { ChainConfig } from "@/config/chains";
import { runAdapterChecks, type AdapterCheckReport, type AdapterTier } from "@/lib/adapterChecks";
import { readEnabledAdapters, parseIndexedAdapters, type EnabledAdapter, type IndexedAdapter } from "@/lib/enabledAdapters";
import { errorMessage } from "@/lib/errors";
import { useIndexerView } from "@/lib/indexer/client";
import { adapterTierDisplay } from "./byo/adapterView";
import { FieldLoading, type VaultScope } from "./VaultGate";

export type EnabledAdapterTier = AdapterTier | "configured";

export interface EnabledAdapterRow {
  adapter: EnabledAdapter;
  /** Undefined while the browser checks are still running, or when they failed to load. */
  tier?: EnabledAdapterTier;
  /** True when the browser checks for this row failed to load. The row offers a retry, never a pass. */
  checkFailed?: boolean;
}

export function enabledTierDisplay(tier: EnabledAdapterTier | undefined, checkFailed = false): { label: string; kind: StatusKind } {
  if (tier === undefined) return checkFailed ? { label: "Checks failed to load", kind: "neutral" } : { label: "Checking", kind: "info" };
  if (tier === "configured") return { label: "Frog Farm deployment", kind: "success" };
  return adapterTierDisplay(tier);
}

/**
 * Every enabled adapter gets the browser checks, Frog Farm's own included. The indexer's latched adapter-changed status
 * blocks on its own. Reviewed comes only from the checks, under the same rule as the request card: a codehash pinned in
 * the signed manifest that equals the live code, with checks a and c passing. The indexer's recorded codehash is used
 * for check a only and never makes an adapter Reviewed. A configured Frog Farm deployment outside the manifest shows as
 * such only while its code and proxy checks pass.
 */
function rowTier(adapter: EnabledAdapter, report?: AdapterCheckReport): EnabledAdapterTier | undefined {
  if (!adapter.liveCodehash || adapter.watch === "adapter-changed") return "blocked";
  if (!report) return undefined;
  const passes = (id: string) => report.checks.find((check) => check.id === id)?.status === "pass";
  if (report.tier !== "reviewed" && adapter.configured && passes("code") && passes("proxy")) return "configured";
  return report.tier;
}

/** Enabled adapters for the scoped vault, each confirmed on-chain, with browser checks for the ones Frog Farm did not ship. */
export function useEnabledAdapters(scope: VaultScope) {
  const { config, vault } = scope;
  const client = usePublicClient({ chainId: config.id });
  const indexed = useIndexerView(config, vault, "adapters", new URLSearchParams(), parseIndexedAdapters, () => 30_000);
  const indexedItems: IndexedAdapter[] | undefined = indexed.data;
  const grantAdapters = scope.state.data?.grants.map((g) => g.adapter) ?? [];
  const originBlock = scope.origin.data?.status === "verified" ? scope.origin.data.blockNumber : undefined;
  const enabled = useQuery({
    queryKey: [
      "enabled-adapters", config.id, vault?.toLowerCase(), originBlock?.toString() ?? "",
      grantAdapters.map((a) => a.toLowerCase()).sort().join(","),
      indexedItems?.map((i) => `${i.adapter}:${i.codehash ?? ""}:${i.status ?? ""}`).join(",") ?? "none",
    ],
    enabled: Boolean(client && vault && scope.verified),
    staleTime: 30_000,
    queryFn: () => readEnabledAdapters(client!, config, vault!, { originBlock, grantAdapters, indexed: indexedItems }),
  });
  const needsChecks = (enabled.data?.adapters ?? []).filter((a) => a.liveCodehash);
  const checks = useQueries({
    queries: needsChecks.map((a) => ({
      queryKey: ["adapter-checks", config.id, a.address, a.recordedCodehash ?? a.liveCodehash, a.recordedCodehash ?? ""],
      staleTime: 5 * 60_000,
      retry: false,
      enabled: Boolean(client),
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        runAdapterChecks({
          client: client!, chainId: config.id, adapter: a.address, codehash: (a.recordedCodehash ?? a.liveCodehash)!,
          signal,
        }),
    })),
  });
  const rows: EnabledAdapterRow[] = (enabled.data?.adapters ?? []).map((adapter) => {
    const index = needsChecks.findIndex((a) => a.address === adapter.address);
    const check = index >= 0 ? checks[index] : undefined;
    return { adapter, tier: rowTier(adapter, check?.data), checkFailed: Boolean(check?.isError) };
  });
  const retryChecks = (address: Address) => {
    const index = needsChecks.findIndex((a) => a.address === address);
    if (index >= 0) void checks[index]?.refetch();
  };
  return { rows, partial: enabled.data?.partial ?? false, query: enabled, retryChecks };
}

export interface EnabledAdaptersSectionProps {
  config: ChainConfig;
  rows: readonly EnabledAdapterRow[];
  loading?: boolean;
  error?: string;
  partial?: boolean;
  canDisable: boolean;
  onDisable: (adapter: Address) => void;
  onRetry?: () => void;
  onRetryChecks?: (adapter: Address) => void;
}

/** "Enabled on this vault": every adapter that is on now, with its tier, codehash and a one-click disable. */
export function EnabledAdaptersSection({
  config, rows, loading, error, partial, canDisable, onDisable, onRetry, onRetryChecks,
}: EnabledAdaptersSectionProps) {
  const changed = rows.filter((row) => row.adapter.watch === "adapter-changed");
  return (
    <section className="vault-ledger ledger-form" data-enabled-adapters>
      <header className="vault-ledger-rail">
        <h2><Icon name="shield" /> Enabled on this vault</h2>
        {!loading && !error && <Status label={rows.length === 1 ? "1 adapter on" : `${rows.length} adapters on`} kind="info" />}
      </header>
      <div className="ledger-form-body">
        <p className="small muted">Every adapter your vault can trade through right now. Turning one off stops every permission that uses it.</p>
        {loading && <FieldLoading label="Reading enabled adapters on-chain" />}
        {error && (
          <Notice kind="danger">
            <strong>Could not read enabled adapters.</strong> {error}
            {onRetry && (
              <>
                {" "}
                <button type="button" className="game-btn game-btn-wood game-btn-sm" onClick={onRetry}>Try again</button>
              </>
            )}
          </Notice>
        )}
        {changed.length > 0 && (
          <Notice kind="danger">
            <strong>Adapter code changed.</strong> The code behind {changed.length === 1 ? "an adapter" : `${changed.length} adapters`} changed after you
            turned it on. Your agent holds until you act. Disable it below.
          </Notice>
        )}
        {partial && !loading && !error && (
          <Notice kind="info">This list covers recent blocks only. An adapter turned on long ago may be missing.</Notice>
        )}
        {!loading && !error && rows.length === 0 && (
          <p className="small">{partial ? "No adapters found in recent blocks. The scan is partial, so check again later." : "No adapters are on for this vault."}</p>
        )}
        {rows.map(({ adapter, tier, checkFailed }) => {
          const display = enabledTierDisplay(tier, checkFailed);
          const txUrl = adapter.lastSet ? explorerUrl(config, "tx", adapter.lastSet.transactionHash) : undefined;
          return (
            <div key={adapter.address} className="flow-param-group" data-adapter={adapter.address} data-adapter-tier={tier ?? "checking"}>
              <div className="ws-check-heading">
                <strong><AddressText config={config} address={adapter.address} /></strong>
                <div className="flow-tags">
                  {adapter.watch === "adapter-changed" && <Status label="Code changed" kind="danger" />}
                  <Status label={display.label} kind={display.kind} />
                </div>
              </div>
              <Kv
                rows={[
                  ["Codehash now", <span key="c" className="mono break">{adapter.liveCodehash ?? "No code at this address"}</span>],
                  ...(adapter.recordedCodehash
                    ? ([["Codehash when enabled", <span key="r" className="mono break">{adapter.recordedCodehash}</span>]] as [string, React.ReactNode][])
                    : []),
                  ...(adapter.lastSet
                    ? ([[
                        "Last changed",
                        txUrl ? (
                          <a key="t" className="text-link" href={txUrl} target="_blank" rel="noreferrer noopener">
                            Block {adapter.lastSet.blockNumber.toString()} <Icon name="external" />
                          </a>
                        ) : (
                          `Block ${adapter.lastSet.blockNumber.toString()}`
                        ),
                      ]] as [string, React.ReactNode][])
                    : []),
                ]}
              />
              {tier === "blocked" && adapter.watch !== "adapter-changed" && (
                <Notice kind="warning">A check failed for this adapter in your browser. Disable it unless you trust it.</Notice>
              )}
              {tier === undefined && checkFailed && (
                <Notice kind="warning">
                  The checks for this adapter failed to load. Retry them before you rely on it.{" "}
                  {onRetryChecks && (
                    <button type="button" className="game-btn game-btn-wood game-btn-sm" onClick={() => onRetryChecks(adapter.address)}>
                      Retry checks
                    </button>
                  )}
                </Notice>
              )}
              <div className="actions">
                <button
                  type="button"
                  className={`btn ${adapter.watch === "adapter-changed" || tier === "blocked" ? "btn-danger" : "btn-secondary"}`}
                  disabled={!canDisable}
                  onClick={() => onDisable(adapter.address)}
                >
                  <Icon name="lock" /> Disable adapter
                </button>
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}

/** Wires EnabledAdaptersSection to the scoped vault and the owner's adapter toggle. */
export function EnabledAdapters({ scope, onDisable }: { scope: VaultScope; onDisable: (adapter: Address) => void }) {
  const { rows, partial, query, retryChecks } = useEnabledAdapters(scope);
  return (
    <EnabledAdaptersSection
      config={scope.config}
      rows={rows}
      loading={query.isPending && query.isFetching}
      error={query.isError ? errorMessage(query.error) : undefined}
      partial={partial}
      canDisable={scope.ownerActions}
      onDisable={onDisable}
      onRetry={() => void query.refetch()}
      onRetryChecks={retryChecks}
    />
  );
}
