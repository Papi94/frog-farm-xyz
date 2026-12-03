"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { EmptyState, ExecutionsMeter, Notice, PageHeading, Status, TxStatus } from "@/components/ui";
import { FieldLoading, ReadError } from "@/components/VaultGate";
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
  const [request, setRequest] = useState<"error" | "loading" | "ready">("error");
  useEffect(() => {
    if (request !== "loading") return;
    const timer = window.setTimeout(() => setRequest("ready"), 800);
    return () => window.clearTimeout(timer);
  }, [request]);
  return (
    <>
      <PageHeading eyebrow="Component states" title="Interface states" description="Loading, empty, failure, rate-limit and transaction states are all part of the UI. These are examples; nothing here is sent." />
      <div className="grid-2">
        <section className="vault-ledger ledger-form">
          <header className="vault-ledger-rail"><h2>Loading a field</h2><Status label="Loading" /></header>
          <div className="ledger-form-body">
            <FieldLoading label="Loading vault preview" />
            <p className="muted small">The layout stays stable while balances and permissions load.</p>
          </div>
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
        <section className="vault-ledger ledger-form">
          <header className="vault-ledger-rail"><h2>Network retry</h2></header>
          <div className="ledger-form-body">
            {request === "ready" ? (
              <div className="stack">
                <Notice kind="success">Sample read restored. No RPC request was made.</Notice>
                <button type="button" className="btn btn-secondary" onClick={() => setRequest("error")}>Simulate another failure</button>
              </div>
            ) : (
              <ReadError title="Could not refresh vault data" retrying={request === "loading"} onRetry={() => setRequest("loading")}>
                Sample RPC failure. Check current chain state before signing.
              </ReadError>
            )}
          </div>
        </section>
        <section className="vault-ledger ledger-form">
          <header className="vault-ledger-rail"><h2>Rate limit reached</h2></header>
          <div className="ledger-form-body">
            <ExecutionsMeter remaining={0n} max={4} windowSeconds={21_600} windowResetsAt={1_796_395_320n} nowSeconds={1_796_381_400n} />
            <p className="small muted">
              An execution above the limit reverts with <code>RateLimited(windowResetsAt)</code>; the app decodes it with the reset time.
            </p>
          </div>
        </section>
        <section className="vault-ledger ledger-form">
          <header className="vault-ledger-rail"><h2>Transaction feedback</h2></header>
          <div className="ledger-form-body">
            <div className="stack">
              {SAMPLE_STATES.map((s) => (
                <TxStatus key={s.status} config={baseConfig} state={s} seal="granted" />
              ))}
            </div>
          </div>
        </section>
        <section className="vault-ledger ledger-form">
          <header className="vault-ledger-rail"><h2>Unverified vault</h2></header>
          <div className="ledger-form-body">
            <Notice kind="danger">No VaultCreated event from the configured factory names this address. It may be a look-alike contract. Owner actions are off.</Notice>
          </div>
        </section>
      </div>
    </>
  );
}
