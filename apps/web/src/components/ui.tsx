"use client";

import type { ReactNode } from "react";
import type { ChainConfig } from "@/config/chains";
import type { TxState } from "@/lib/tx";
import { shortAddress } from "@/lib/format";

export function explorerUrl(config: ChainConfig, kind: "tx" | "address", value: string): string | undefined {
  const base = config.chain.blockExplorers?.default.url;
  return base ? `${base.replace(/\/$/, "")}/${kind}/${value}` : undefined;
}

export function AddressText({ config, address, full = false }: { config: ChainConfig; address: string; full?: boolean }) {
  const url = explorerUrl(config, "address", address);
  const label = full ? address : shortAddress(address);
  return url ? (
    <a className="mono" href={url} target="_blank" rel="noreferrer" title={address}>
      {label}
    </a>
  ) : (
    <span className="mono" title={address}>
      {label}
    </span>
  );
}

export function TxStatus({ config, state }: { config: ChainConfig; state: TxState }) {
  if (state.status === "idle") return null;
  const hash = "hash" in state ? state.hash : undefined;
  const link = hash ? explorerUrl(config, "tx", hash) : undefined;
  const label = {
    signing: "Waiting for wallet signature…",
    pending: "Submitted, waiting for confirmation…",
    confirmed: "Confirmed.",
    failed: `Failed: ${state.status === "failed" ? state.error : ""}`,
    unconfirmed: `Submitted, but the confirmation could not be read (${
      state.status === "unconfirmed" ? state.error : ""
    }). Check the transaction in the explorer before doing anything again; it may still be mined.`,
  }[state.status];
  return (
    <p className={`tx tx-${state.status}`} role="status">
      {label}{" "}
      {hash &&
        (link ? (
          <a className="mono" href={link} target="_blank" rel="noreferrer">
            {shortAddress(hash)}
          </a>
        ) : (
          <span className="mono">{hash}</span>
        ))}
    </p>
  );
}

export function Callout({ tone, children }: { tone: "info" | "warn" | "danger"; children: ReactNode }) {
  return <div className={`callout callout-${tone}`}>{children}</div>;
}

export function Section({ title, children, actions }: { title: string; children: ReactNode; actions?: ReactNode }) {
  return (
    <section className="card">
      <header className="card-header">
        <h2>{title}</h2>
        {actions}
      </header>
      {children}
    </section>
  );
}
