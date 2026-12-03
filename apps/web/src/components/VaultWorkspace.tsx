"use client";

import { useState } from "react";
import type { Address } from "viem";
import type { ChainConfig } from "@/config/chains";
import { errorMessage, useVaultState } from "@/lib/hooks";
import { FarmhandParamsEditor } from "./FarmhandParamsEditor";
import { OwnerTools } from "./OwnerTools";
import { SetupWizard } from "./SetupWizard";
import { VaultDetail } from "./VaultDetail";
import { AddressText, Callout } from "./ui";

const TABS = [
  { id: "overview", label: "Overview" },
  { id: "setup", label: "Setup wizard" },
  { id: "params", label: "Farmhand params" },
  { id: "owner", label: "Owner tools" },
] as const;

type TabId = (typeof TABS)[number]["id"];

export function VaultWorkspace({ config, vault, account }: { config: ChainConfig; vault: Address; account: Address }) {
  const [tab, setTab] = useState<TabId>("overview");
  const state = useVaultState(config, vault);

  if (state.isLoading) return <p className="card">Loading vault…</p>;
  if (state.error || !state.data) {
    return <Callout tone="danger">Could not read vault {vault}: {errorMessage(state.error)}</Callout>;
  }
  const isOwner = state.data.owner.toLowerCase() === account.toLowerCase();

  return (
    <div className="workspace">
      <div className="card">
        <h2>
          Vault <AddressText config={config} address={vault} full />
        </h2>
        <p className="small">
          Owner <AddressText config={config} address={state.data.owner} full /> on {config.name}.{" "}
          {isOwner ? (
            <strong>You own this vault.</strong>
          ) : (
            <strong className="error">The connected account is not the owner. Owner actions are disabled.</strong>
          )}
        </p>
        <nav className="tabs" aria-label="Vault sections">
          {TABS.map((t) => (
            <button
              key={t.id}
              type="button"
              className={tab === t.id ? "tab active" : "tab"}
              onClick={() => setTab(t.id)}
              aria-pressed={tab === t.id}
            >
              {t.label}
            </button>
          ))}
        </nav>
      </div>
      {tab === "overview" && <VaultDetail config={config} state={state.data} isOwner={isOwner} />}
      {tab === "setup" && <SetupWizard config={config} state={state.data} account={account} isOwner={isOwner} />}
      {tab === "params" && <FarmhandParamsEditor config={config} vault={vault} />}
      {tab === "owner" && <OwnerTools config={config} state={state.data} account={account} isOwner={isOwner} />}
    </div>
  );
}
