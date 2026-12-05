"use client";

import { useQueries, useQuery } from "@tanstack/react-query";
import type { Address } from "viem";
import { usePublicClient } from "wagmi";
import { Icon } from "@/components/icons";
import { AddressText, explorerUrl, Kv, Notice, Status, type StatusKind } from "@/components/ui";
import type { ChainConfig } from "@/config/chains";
import { runAdapterChecks, type AdapterTier } from "@/lib/adapterChecks";
import { readEnabledAdapters, parseIndexedAdapters, type EnabledAdapter, type IndexedAdapter } from "@/lib/enabledAdapters";
import { errorMessage } from "@/lib/errors";
import { useIndexerView } from "@/lib/indexer/client";
import { adapterTierDisplay } from "./byo/adapterView";
import { FieldLoading, type VaultScope } from "./VaultGate";

export type EnabledAdapterTier = AdapterTier | "configured";

export interface EnabledAdapterRow {
  adapter: EnabledAdapter;
  /** Undefined while the browser checks are still running. */
  tier?: EnabledAdapterTier;
}

export function enabledTierDisplay(tier: EnabledAdapterTier | undefined): { label: string; kind: StatusKind } {
  if (tier === undefined) return { label: "Checking", kind: "info" };
  if (tier === "configured") return { label: "Frog Farm deployment", kind: "success" };
  return adapterTierDisplay(tier);
}

function rowTier(adapter: EnabledAdapter, checked?: AdapterTier): EnabledAdapterTier | undefined {
  if (!adapter.liveCodehash) return "blocked";
  if (adapter.recordedCodehash && adapter.recordedCodehash !== adapter.liveCodehash) return "blocked";
  if (adapter.inManifest) return "reviewed";
  if (adapter.configured) return "configured";
  return checked;
}

/** Enabled adapters for the scoped vault, each confirmed on-chain, with browser checks for the ones Frog Farm did not ship. */
export function useEnabledAdapters(scope: VaultScope) {
  const { config, vault } = scope;
  const client = usePublicClient({ chainId: config.id });
  const indexed = useIndexerView(config, vault, "adapters", new URLSearchParams(), (value) => parseIndexedAdapters(value), () => 30_000);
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
  const needsChecks = (enabled.data?.adapters ?? []).filter((a) => a.liveCodehash && !a.inManifest && !a.configured);
  const checks = useQueries({
    queries: needsChecks.map((a) => ({
      queryKey: ["adapter-checks", config.id, a.address, a.recordedCodehash ?? a.liveCodehash],
      staleTime: 5 * 60_000,
      enabled: Boolean(client),
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        runAdapterChecks({ client: client!, chainId: config.id, adapter: a.address, codehash: (a.recordedCodehash ?? a.liveCodehash)!, signal }),
    })),
  });
  const rows: EnabledAdapterRow[] = (enabled.data?.adapters ?? []).map((adapter) => {
    const index = needsChecks.findIndex((a) => a.address === adapter.address);
    return { adapter, tier: rowTier(adapter, index >= 0 ? checks[index]?.data?.tier : undefined) };
  });
  return { rows, partial: enabled.data?.partial ?? false, query: enabled };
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
}

/** "Enabled on this vault": every adapter that is on now, with its tier, codehash and a one-click disable. */
export function EnabledAdaptersSection({ config, rows, loading, error, partial, canDisable, onDisable, onRetry }: EnabledAdaptersSectionProps) {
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
        {!loading && !error && rows.length === 0 && <p className="small">No adapters are on for this vault.</p>}
        {rows.map(({ adapter, tier }) => {
          const display = enabledTierDisplay(tier);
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
  const { rows, partial, query } = useEnabledAdapters(scope);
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
    />
  );
}
