"use client";

import { useState } from "react";
import { ActivityList } from "@/components/ActivityList";
import { Icon } from "@/components/icons";
import { Notice, PageHeading } from "@/components/ui";
import { useVaultScope, VaultGate } from "@/components/VaultGate";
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
        eyebrow="The farm journal"
        title="Every action leaves a trail."
        description={`On-chain events for ${scope.vault ? scope.name : "your field"}: swaps, grants and their rate limits, revocations, token and adapter settings, withdrawals and owner calls.`}
      />
      <div className="ws-journal-banner">
        <div>
          <Icon name="activity" />
          <strong>Grant → rate limit → execution → revocation</strong>
        </div>
        <p>
          Every row is a vault event you can verify on-chain. Off-chain decision records (validation, policy and simulation) come later from the backend,
          behind a feature flag.
        </p>
      </div>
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
                  <span>Event type</span>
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
                    <span>Find an event</span>
                    <input type="search" value={search} placeholder="Grant id, token, address or tx hash" onChange={(e) => setSearch(e.target.value)} />
                  </label>
                  <button className="btn btn-secondary" type="submit">
                    Search
                  </button>
                </form>
                <span className="ws-count mono">{items.length} ENTRIES</span>
              </div>
              {activity.error && <Notice kind="warning">Activity scan failed: {errorMessage(activity.error)}</Notice>}
              {!activity.data ? (
                <p className="muted">Reading vault events…</p>
              ) : (
                <>
                  <ActivityList items={items} state={state} config={scope.config} demo={scope.demo} />
                  <p className="ws-audit-footnote">
                    {scope.demo
                      ? "Demo data: every address, block and transaction here is sample data."
                      : `Blocks ${activity.data.fromBlock}–${activity.data.toBlock} on ${scope.config.name}, scanned in bounded eth_getLogs chunks.`}
                  </p>
                </>
              )}
            </>
          );
        }}
      </VaultGate>
    </>
  );
}
