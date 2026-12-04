"use client";

import Link from "next/link";
import type { ReactNode } from "react";
import { useConnection, useSwitchChain } from "wagmi";
import { Icon } from "@/components/icons";
import { useFarm } from "@/components/FarmContext";
import { AddressText, ChainLabel, Kv, OwnerNote, PageHeading, Status, Switch } from "@/components/ui";
import { chainConfigs, type ChainConfig } from "@/config/chains";
import { features } from "@/config/features";
import type { SupportedChainId } from "@/config/wagmi";
import { formatDuration } from "@/lib/format";
import { useLocalStorage } from "@/lib/hooks";
import { DEFAULT_MAX_EXECUTIONS_PER_WINDOW, DEFAULT_WINDOW_SECONDS } from "@/lib/vaultCalls";

export function SettingsScreen() {
  const { account, config: activeConfig, pickChain } = useFarm();
  const { isConnected } = useConnection();
  const { mutate: switchChain } = useSwitchChain();
  const [compact, setCompact] = useLocalStorage("frogfarm:pref:compact");
  const [motion, setMotion] = useLocalStorage("frogfarm:pref:motion");
  return (
    <>
      <PageHeading
        eyebrow="Settings & tools · Tool Shed"
        title="Settings & networks"
        description="Display preferences for this browser and live contract records across all supported networks."
      />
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
          <header className="vault-ledger-rail"><h2><Icon name="wallet" /> Owner keys &amp; guardrails</h2></header>
          <div className="ledger-form-body">
            <Status label={account ? "Wallet connected" : "No wallet connected"} kind={account ? "success" : "neutral"} />
            <Kv
              rows={[
                ["Owner", account ? <AddressText key="a" address={account} /> : "—"],
                ["Wallet integration", "Injected browser wallets (EIP-6963)"],
                ["Agent proposals", features.agentProposals ? "Flag on, renders nothing until its guardrails exist" : "Off"],
                ["Default energy cap", `${DEFAULT_MAX_EXECUTIONS_PER_WINDOW} trades per ${formatDuration(DEFAULT_WINDOW_SECONDS)}`],
              ]}
            />
            <Link className="game-btn game-btn-wood game-btn-sm" href="/connect">
              Wallet &amp; network settings
            </Link>
          </div>
        </section>
        {chainConfigs.map((c) => (
          <ChainCard
            key={c.id}
            config={c}
            active={c.id === activeConfig.id}
            onSwitch={() => {
              pickChain(c.id);
              if (isConnected && c.factory) switchChain({ chainId: c.id as SupportedChainId });
            }}
          />
        ))}
      </div>
      <OwnerNote />
    </>
  );
}

function ChainCard({ config, active, onSwitch }: { config: ChainConfig; active: boolean; onSwitch: () => void }) {
  const addr = (a: string | undefined | null): ReactNode => (a ? <AddressText config={config} address={a} /> : "Not deployed yet");
  return (
    <section className="vault-ledger ledger-form">
      <header className="vault-ledger-rail">
        <h2><Icon name="layers" /> {config.name}</h2>
        <div className="read-permit-badges">
          <ChainLabel name={config.name} testnet={config.testnet} future={!config.factory} />
          {active && <Status label="Active" kind="success" />}
        </div>
      </header>
      <div className="ledger-form-body">
        <Kv
          rows={[
            ["Chain ID", String(config.id)],
            ["RPC (public reads)", <span key="r" className="mono break">{config.rpcUrl}</span>],
            ["Factory", addr(config.factory)],
            ["Factory deploy block", config.factoryDeployBlock?.toString() ?? "Not set"],
            ["Sequencer uptime feed", addr(config.sequencerUptimeFeed)],
            ["Adapters", config.adapters.length ? config.adapters.map((a) => a.label).join(", ") : "None deployed yet"],
            ["Tokens", config.tokens.length ? config.tokens.map((t) => t.symbol).join(", ") : "None configured"],
            ["Native fee token", config.nativeSymbol],
            ["Log scan", `${config.logChunkBlocks} blocks per request`],
            ["Farm search", `Up to ${config.factoryScanLimits.discoveryChunks} log requests back from the newest block`],
            ["Origin check", `Up to ${config.factoryScanLimits.originChunks} log requests back from the newest block`],
            ["Scan request limit", `${config.factoryScanLimits.rpcRequests} requests per factory scan, retries included`],
          ]}
        />
        {!active && (
          <button type="button" className="game-btn game-btn-wood game-btn-sm" onClick={onSwitch}>
            Switch to {config.name}
          </button>
        )}
        <p className="small muted">Testnet deployment addresses come from the checked-in deployment records.</p>
      </div>
    </section>
  );
}
