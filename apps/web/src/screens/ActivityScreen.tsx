"use client";

import { useState } from "react";
import { ActivityList } from "@/components/ActivityList";
import { PageHeading } from "@/components/ui";
import { ReadError, Skeleton, useVaultScope, VaultGate } from "@/components/VaultGate";
import { ACTIVITY_FILTERS, describeActivity, type ActivityFilter } from "@/lib/activityText";
import { errorMessage, useActivity } from "@/lib/hooks";
import { tokenMeta } from "@/lib/tokens";

export function ActivityScreen() {
  const scope = useVaultScope();
  const activity = useActivity(scope.config, scope.verified ? scope.vault : undefined);
  const [filter, setFilter] = useState<ActivityFilter>("all");
  const [search, setSearch] = useState("");
  const [query, setQuery] = useState("");

  return (
    <>
      <PageHeading
        eyebrow="On-chain activity"
        title="Activity"
        description={`Verified on-chain trades, deposits, withdrawals, permission changes, and owner calls for ${scope.vault ? scope.name : "your vault"}.`}
      />
      <VaultGate scope={scope}>
        {(state) => {
          const kinds = ACTIVITY_FILTERS.find((f) => f.id === filter)?.kinds ?? [];
          const items = (activity.data?.items ?? [])
            .filter((a) => kinds.length === 0 || kinds.includes(a.kind))
            .filter((a) => {
              if (!query) return true;
              const t = describeActivity(a, (x) => tokenMeta(state, x, scope.config));
              const hay = `${t.title} ${t.summary} ${a.kind} ${a.transactionHash ?? ""} ${Object.values(a.args).map(String).join(" ")}`.toLowerCase();
              return hay.includes(query.toLowerCase());
            });
          return (
            <>
              <div className="ws-filterbar">
                <label className="field">
                  <span>Activity type</span>
                  <select value={filter} onChange={(e) => setFilter(e.target.value as ActivityFilter)}>
                    {ACTIVITY_FILTERS.map((f) => (
                      <option key={f.id} value={f.id}>
                        {f.label}
                      </option>
                    ))}
                  </select>
                </label>
                <form
                  className="ws-search-form"
                  onSubmit={(e) => {
                    e.preventDefault();
                    setQuery(search);
                  }}
                >
                  <label className="field">
                    <span>Search activity</span>
                    <input type="search" value={search} placeholder="Token, action, or transaction hash" onChange={(e) => setSearch(e.target.value)} />
                  </label>
                  <button className="btn btn-secondary" type="submit">
                    Search
                  </button>
                </form>
                <span className="ws-count mono">{items.length} ENTRIES</span>
              </div>
              {activity.error && <ReadError title="Activity scan failed" retrying={activity.isFetching} onRetry={() => void activity.refetch()}>{errorMessage(activity.error)}</ReadError>}
              {!activity.data ? (
                !activity.error && (
                  <div className="stack" role="status" aria-busy="true">
                    <Skeleton label="Reading recent vault activity" />
                    <p className="small muted">
                      Checking recent blocks on {scope.config.name}. Larger ranges can take a few seconds.
                    </p>
                  </div>
                )
              ) : (
                <>
                  {activity.data.settingsReceiptsPartial && !activity.settingsReceiptsLoading && (
                    <ReadError title="Some activity is missing" retrying={activity.isFetching} onRetry={() => void activity.refetch()}>
                      Some hire and settings transactions could not be checked on-chain.
                    </ReadError>
                  )}
                  <ActivityList key={state.address} items={items} chainItems={activity.data.items} inboundTransfersPartial={activity.data.inboundTransfersPartial} state={state} config={scope.config} />
                  <p className="ws-audit-footnote">
                    Blocks {activity.data.fromBlock.toString()} to {activity.data.toBlock.toString()} on {scope.config.name}.
                  </p>
                </>
              )}
            </>
          );
        }}
      </VaultGate>
      {!scope.vault && !scope.config.indexerUrl && <p className="muted small">Reports not connected</p>}
    </>
  );
}
