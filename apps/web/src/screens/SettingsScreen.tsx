"use client";

import Link from "next/link";
import type { ReactNode } from "react";
import { Icon } from "@/components/icons";
import { useFarm } from "@/components/FarmContext";
import { AddressText, ChainLabel, Kv, OwnerNote, PageHeading, Status, Switch } from "@/components/ui";
import { chainConfigs, type ChainConfig } from "@/config/chains";
import { features } from "@/config/features";
import { formatDuration } from "@/lib/format";
import { useLocalStorage } from "@/lib/hooks";
import { DEFAULT_MAX_EXECUTIONS_PER_WINDOW, DEFAULT_WINDOW_SECONDS } from "@/lib/vaultCalls";

export function SettingsScreen() {
  const { account, demo } = useFarm();
  const [compact, setCompact] = useLocalStorage("frogfarm:pref:compact");
  const [motion, setMotion] = useLocalStorage("frogfarm:pref:motion");
  return (
    <>
      <PageHeading eyebrow="This browser" title="Settings" description="Display preferences for this browser, plus the explicit chain configuration the app uses." />
      <div className="grid-2">
        <section className="vault-ledger ledger-form">
          <header className="vault-ledger-rail"><h2><Icon name="settings" /> Display preferences</h2></header>
          <div className="ledger-form-body">
            <p className="muted">Stored in this browser only.</p>
            <Switch label="Compact farm view" description="Tighter cards and rows across the farm." checked={compact === "true"} onChange={(v) => setCompact(v ? "true" : null)} />
            <Switch label="Reduce motion" description="Keep transitions and loading indicators still." checked={motion === "true"} onChange={(v) => setMotion(v ? "true" : null)} />
            <p className="small muted">Your system&apos;s reduced-motion preference is also respected.</p>
          </div>
        </section>
        <section className="vault-ledger ledger-form">
          <header className="vault-ledger-rail"><h2><Icon name="wallet" /> Wallet and flags</h2></header>
          <div className="ledger-form-body">
            <Status label={demo ? "Demo data" : account ? "Wallet connected" : "No wallet connected"} kind={demo ? "info" : account ? "success" : "neutral"} />
            <Kv
              rows={[
                ["Owner", account ? <AddressText key="a" address={account} /> : "—"],
                ["Wallet integration", demo ? "None in demo mode" : "Injected browser wallets (EIP-6963)"],
                ["Demo mode", features.demoMode ? "On (NEXT_PUBLIC_DEMO_MODE)" : "Off"],
                ["Agent proposals", features.agentProposals ? "Flag on, renders nothing until its guardrails exist" : "Off"],
                ["Design routes", features.showDesignRoutes ? "On" : "Off"],
                ["Recommended rate limit", `${DEFAULT_MAX_EXECUTIONS_PER_WINDOW} executions per ${formatDuration(DEFAULT_WINDOW_SECONDS)}`],
              ]}
            />
            <Link className="btn btn-secondary" href="/connect">
              Open wallet entry
            </Link>
          </div>
        </section>
        {chainConfigs.map((c) => (
          <ChainCard key={c.id} config={c} />
        ))}
      </div>
      <OwnerNote />
    </>
  );
}

function ChainCard({ config }: { config: ChainConfig }) {
  const addr = (a: string | undefined | null): ReactNode => (a ? <AddressText config={config} address={a} /> : "Not configured");
  return (
    <section className="vault-ledger ledger-form">
      <header className="vault-ledger-rail">
        <h2><Icon name="layers" /> {config.name}</h2>
        <ChainLabel name={config.name} testnet={config.testnet} />
      </header>
      <div className="ledger-form-body">
        <Kv
          rows={[
            ["Chain ID", String(config.id)],
            ["RPC (public reads)", <span key="r" className="mono break">{config.rpcUrl}</span>],
            ["Factory", addr(config.factory)],
            ["Factory deploy block", config.factoryDeployBlock?.toString() ?? "Not set"],
            ["Sequencer uptime feed", addr(config.sequencerUptimeFeed)],
            ["Adapters", config.adapters.length ? config.adapters.map((a) => a.label).join(", ") : "None configured"],
            ["Tokens", config.tokens.length ? config.tokens.map((t) => t.symbol).join(", ") : "None configured"],
            ["Native fee token", config.nativeSymbol],
            ["Log scan", `${config.logChunkBlocks} blocks per request, at most ${config.maxScanBlocks} per refresh`],
          ]}
        />
        <p className="small muted">Deployment addresses come from NEXT_PUBLIC_* variables. Empty means not deployed; the UI says so instead of guessing.</p>
      </div>
    </section>
  );
}
