"use client";

import Link from "next/link";
import { NoVaultGuard } from "@/components/NoVaultGuard";
import type { Address } from "viem";
import { art } from "@/art/manifest";
import { AgentsSubnav } from "@/components/AgentsSubnav";
import { ByoPanel } from "@/components/byo";
import { useFarm, useSelectedVault, vaultHref } from "@/components/FarmContext";
import { Icon } from "@/components/icons";
import { SpotArt } from "@/components/SpotArt";
import { Notice, PageHeading, Status } from "@/components/ui";
import type { ChainConfig } from "@/config/chains";
import { protectionsHref } from "@/lib/byoTemplates";
import { byoChainAvailability } from "@/lib/farmhandRoster";
import { shortAddress } from "@/lib/format";
import { useFieldName, useVaultState } from "@/lib/hooks";
import { isLivePermit } from "@/lib/policy";

export interface AgentsHubViewProps {
  config: ChainConfig;
  vault?: Address;
  vaultName?: string;
  activePermissionCount?: number;
}

/**
 * Agents overview (/agents): one bring-your-own-agent card with the 3-step prompt flow,
 * selected vault strip, and compact Farmhand cards.
 */
export function AgentsHubView({
  config,
  vault,
  vaultName,
  activePermissionCount = 0,
}: AgentsHubViewProps) {
  const templatesHref = vaultHref("/agents/templates", vault);
  const readyMadeHref = vaultHref("/farmhands", vault);
  const vaultProtections = protectionsHref(vault);
  const byo = byoChainAvailability(config.id, config.name);

  return (
    <div className="ff-agents-page">
      <AgentsSubnav active="hub" vault={vault} chainId={config.id} chainName={config.name} />

      <PageHeading
        eyebrow="Bring your own agent"
        title="Agents"
        description="Bring your own agent. It trades only inside the limits you sign. Or hire a Farmhand."
        actions={
          <div className="actions">
            <Link href={templatesHref} className="game-btn game-btn-wood">
              <Icon name="book" /> Set up your agent
            </Link>
            <Link href={readyMadeHref} className="game-btn game-btn-wood">
              <Icon name="sprout" /> Farmhands
            </Link>
          </div>
        }
      />

      {!byo.canPair && (
        <Notice kind="info">
          <strong>{byo.badgeLabel} on {config.name}.</strong> {byo.detail}
        </Notice>
      )}

      <section className="ff-agents-section" aria-label="Bring your own agent">
        <ByoPanel vault={vault} chainId={config.id} chainName={config.name} />
      </section>

      <section className="ff-agents-vault-strip" aria-label="Selected vault status">
        <div className="ff-agents-vault-meta">
          <span className="barn-kicker">
            <Icon name="barn" /> SELECTED VAULT · {config.name.toUpperCase()}
          </span>
          <h3>
            {vault ? `${vaultName ?? "Vault"} · ${shortAddress(vault)}` : "No vault selected yet"}
          </h3>
          <p className="muted small">
            {vault
              ? activePermissionCount > 0
                ? `${activePermissionCount} active ${activePermissionCount === 1 ? "permission" : "permissions"} on-chain.`
                : "No active permissions on this vault yet."
              : "Select a vault when you are ready to sign limits."}
          </p>
        </div>
        <div className="actions">
          {vault ? (
            <>
              <Link href={vaultHref("/vault", vault)} className="game-btn game-btn-wood game-btn-sm">
                Open vault
              </Link>
              <Link href={vaultProtections} className="game-btn game-btn-parchment game-btn-sm">
                <Icon name="shield" /> Protections
              </Link>
            </>
          ) : (
            <Link href="/" className="game-btn game-btn-wood game-btn-sm">
              Select a vault
            </Link>
          )}
        </div>
      </section>

      <section className="ff-agents-section" aria-labelledby="agents-ready-made-title">
        <div className="ff-agents-section-head">
          <div>
            <span className="barn-kicker">FARMHANDS</span>
            <h2 id="agents-ready-made-title">Ready-made agents we run for you</h2>
          </div>
          <Link href={readyMadeHref} className="game-btn game-btn-wood game-btn-sm">
            All Farmhands
          </Link>
        </div>

        <div className="ff-agents-readymade-grid">
          <article className="ff-home-agent-card">
            <div className="ff-home-agent-top">
              <span className="ff-home-agent-stage">
                <SpotArt asset={art.weathervane} className="ff-home-agent-art" priority />
              </span>
              <div className="ff-home-agent-id">
                <Status label="Live · 50-day trend" kind="success" />
                <h3>Weathervane</h3>
                <p>Follows the 50-day trend. Holds Bitcoin in uptrends, cash in downtrends.</p>
              </div>
            </div>
            <div className="ff-home-agent-actions">
              <Link href={vault ? `/farmhands?vault=${vault}&farmhand=weathervane` : "/farmhands?farmhand=weathervane"} className="game-btn game-btn-wood game-btn-sm">
                Try Weathervane
              </Link>
              <Link href={vaultHref("/configure", vault)} className="text-link small">
                How it works <Icon name="arrow" />
              </Link>
            </div>
          </article>

          <article className="ff-home-agent-card">
            <div className="ff-home-agent-top">
              <span className="ff-home-agent-stage">
                <SpotArt asset={art.trenchDigger} className="ff-home-agent-art" priority />
              </span>
              <div className="ff-home-agent-id">
                <Status label="Live · Dip buyer" kind="success" />
                <h3>Trench Digger</h3>
                <p>Buys dips in small steps. Optional take profit.</p>
              </div>
            </div>
            <div className="ff-home-agent-actions">
              <Link
                href={vault ? `/farmhands?vault=${vault}&farmhand=trench-digger` : "/farmhands?farmhand=trench-digger"}
                className="game-btn game-btn-wood game-btn-sm"
              >
                Try Trench Digger
              </Link>
              <Link href="/docs/the-agents" className="text-link small">
                How it works <Icon name="arrow" />
              </Link>
            </div>
          </article>
        </div>
      </section>
    </div>
  );
}

export function AgentsHubScreen() {
  const { config } = useFarm();
  const { vault } = useSelectedVault();
  const state = useVaultState(config, vault);
  const [name] = useFieldName(config.id, vault);
  const activeCount = state.data
    ? state.data.grants.filter((grant) => isLivePermit(grant, state.data!.nowSeconds)).length
    : 0;

  return (
    <NoVaultGuard before={<AgentsSubnav active="hub" vault={vault} chainId={config.id} chainName={config.name} />}>
      <AgentsHubView
        config={config}
        vault={vault}
        vaultName={name}
        activePermissionCount={activeCount}
      />
    </NoVaultGuard>
  );
}
