"use client";

import Link from "next/link";
import { useState } from "react";
import { EmptyState, ExecutionsMeter, Notice, PageHeading, Status, TxStatus } from "@/components/ui";
import { baseConfig } from "@/config/chains";
import type { TxState } from "@/lib/tx";

const SAMPLE_STATES: TxState[] = [
  { status: "signing" },
  { status: "pending", hash: "0xde30000000000000000000000000000000000000000000000000000000000001" },
  { status: "confirmed", hash: "0xde30000000000000000000000000000000000000000000000000000000000001" },
  { status: "failed", error: "RateLimited(1796395320) [FrogVault]: rate limit reached; the window resets at 2026-12-04T14:42:00Z" },
];

/** Interface states: loading, empty, error, rate-limited and transaction feedback. Examples only; nothing is sent. */
export function StatesScreen() {
  const [retried, setRetried] = useState(false);
  return (
    <>
      <PageHeading eyebrow="Component states" title="A farm for every forecast." description="Loading, empty, failure, rate-limit and transaction states are all part of the UI. These are examples; nothing here is sent." />
      <div className="grid-2">
        <section className="card">
          <div className="card-head">
            <h2>Loading a field</h2>
            <Status label="Loading" />
          </div>
          <div className="ws-skeleton-demo" role="status" aria-label="Loading vault preview">
            <span className="ws-skeleton ws-skeleton-short" />
            <span className="ws-skeleton ws-skeleton-title" />
            <span className="ws-skeleton ws-skeleton-line" />
            <span className="ws-skeleton ws-skeleton-line" />
            <span className="ws-skeleton ws-skeleton-button" />
          </div>
          <p className="muted small">The layout stays stable while balances and permissions load.</p>
        </section>
        <EmptyState
          eyebrow="Your own patch of land"
          title="No vaults yet."
          description="Your first field is waiting. Create a vault that you own and control."
          actions={
            <Link className="btn btn-primary" href="/deploy">
              Create a vault
            </Link>
          }
        />
        <section className="card">
          <h2>A connection needs attention.</h2>
          <Notice kind="danger">An RPC request did not complete. Balances and permission status could not be refreshed.</Notice>
          <p className="muted">Review current chain state before signing anything.</p>
          <button type="button" className="btn btn-primary" onClick={() => setRetried(true)}>
            Retry example request
          </button>
          {retried && <span className="ws-retry-result" role="status">Example only: nothing was requested.</span>}
        </section>
        <section className="card">
          <h2>Rate limit reached</h2>
          <ExecutionsMeter remaining={0n} max={4} windowSeconds={21_600} windowResetsAt={1_796_395_320n} nowSeconds={1_796_381_400n} />
          <p className="small muted">
            An execution above the limit reverts with <code>RateLimited(windowResetsAt)</code>; the app decodes it with the reset time.
          </p>
        </section>
        <section className="card">
          <h2>Transaction feedback</h2>
          <div className="stack">
            {SAMPLE_STATES.map((s) => (
              <TxStatus key={s.status} config={baseConfig} state={s} />
            ))}
          </div>
        </section>
        <section className="card">
          <h2>Unverified vault</h2>
          <Notice kind="danger">No VaultCreated event from the configured factory names this address. It may be a look-alike contract. Owner actions are off.</Notice>
        </section>
      </div>
    </>
  );
}
