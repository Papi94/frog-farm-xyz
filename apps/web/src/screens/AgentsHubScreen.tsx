"use client";

import Link from "next/link";
import type { Address } from "viem";
import { art } from "@/art/manifest";
import { AgentsSubnav } from "@/components/AgentsSubnav";
import { ByoBadge, ByoPanel } from "@/components/byo";
import { useFarm, useSelectedVault, vaultHref } from "@/components/FarmContext";
import { Icon } from "@/components/icons";
import { SpotArt } from "@/components/SpotArt";
import { TrustStrip } from "@/components/TrustStrip";
import { Notice, PageHeading, Status } from "@/components/ui";
import type { ChainConfig } from "@/config/chains";
import {
  BYO_HOME_STEPS,
  HOSTED_SKILL_PATH,
  protectionsHref,
  STRATEGY_TEMPLATES,
} from "@/lib/byoTemplates";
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
 * Primary Agents hub (/agents): puts bring-your-own-agent pairing, starter templates,
 * agent requests inbox, and ready-made agents in one clear, plain-language overview.
 */
export function AgentsHubView({
  config,
  vault,
  vaultName,
  activePermissionCount = 0,
}: AgentsHubViewProps) {
  const pairHref = vaultHref("/agents/pair", vault);
  const templatesHref = vaultHref("/agents/templates", vault);
  const inboxHref = vaultHref("/inbox", vault);
  const readyMadeHref = vaultHref("/farmhands", vault);
  const vaultProtections = protectionsHref(vault);
  const byo = byoChainAvailability(config.id, config.name);

  return (
    <div className="ff-agents-page">
      <AgentsSubnav active="hub" vault={vault} chainId={config.id} chainName={config.name} />

      <PageHeading
        eyebrow="Bring your own agent"
        title="Agents"
        description="Run your own trading agent inside on-chain permissions, copy a starter template for OpenCode or Claude Code, or try a ready-made agent."
        actions={
          <div className="actions">
            {byo.canPair ? (
              <Link href={pairHref} className="game-btn game-btn-gold">
                <Icon name="permit" /> {byo.ctaLabel}
              </Link>
            ) : (
              <Status label={byo.badgeLabel} kind={byo.badgeKind} />
            )}
            <Link href={templatesHref} className="game-btn game-btn-wood">
              <Icon name="book" /> Starter templates
            </Link>
          </div>
        }
      />

      {!byo.canPair && (
        <Notice kind="info">
          <strong>{byo.badgeLabel} on {config.name}.</strong> {byo.detail}
        </Notice>
      )}

      {/* Quick path strip: 4 core surfaces under Agents */}
      <section className="ff-agents-hero" aria-labelledby="agents-hub-lead">
        <div className="ff-agents-hero-stage">
          <SpotArt asset={art.customAgentFarmhand} className="ff-agents-hero-art" priority />
          <Status label={byo.badgeLabel} kind={byo.badgeKind} />
        </div>

        <div className="ff-agents-hero-body">
          <ByoBadge />
          <h2 id="agents-hub-lead">Your agent can read anything and follow any strategy</h2>
          <p className="ff-agents-hero-copy">
            Your money stays in your vault contract. Your agent only gets the caps, token pair, rate window, and expiry you sign, and every check-in report is signed and checked.
          </p>

          <ol className="ff-agents-steps" aria-label="Three steps to run your own agent">
            {BYO_HOME_STEPS.map((item) => (
              <li key={item.step} className="ff-agents-step">
                <span className="home-beat-num">{item.step}</span>
                <div>
                  <strong>{item.title}</strong>
                  <p>{item.text}</p>
                </div>
              </li>
            ))}
          </ol>

          <div className="ff-agents-quick-grid">
            {byo.canPair ? (
              <Link href={pairHref} className="ff-agents-quick-tile">
                <span className="ff-agents-quick-icon"><Icon name="permit" /></span>
                <span>
                  <strong>{byo.status === "live" ? "Pair your agent" : byo.ctaLabel}</strong>
                  <small>
                    {byo.status === "live"
                      ? "Paste a pairing link, match the 4-word code, and sign limits."
                      : "Pairing and simulation are live on Base Sepolia; test pools have limited pricing."}
                  </small>
                </span>
              </Link>
            ) : (
              <button
                type="button"
                disabled
                className="ff-agents-quick-tile ff-agents-quick-tile--disabled"
                aria-describedby="pair-unavailable-note"
              >
                <span className="ff-agents-quick-icon" aria-hidden="true"><Icon name="permit" /></span>
                <span>
                  <strong>Pair your agent · {byo.badgeLabel}</strong>
                  <small id="pair-unavailable-note">
                    Use Hedera testnet or Base Sepolia to pair and trade.
                  </small>
                </span>
              </button>
            )}
            <Link href={templatesHref} className="ff-agents-quick-tile">
              <span className="ff-agents-quick-icon"><Icon name="book" /></span>
              <span>
                <strong>Starter templates</strong>
                <small>OpenCode, Claude Code, and 3 swappable trading strategies.</small>
              </span>
            </Link>
            <Link href={inboxHref} className="ff-agents-quick-tile">
              <span className="ff-agents-quick-icon"><Icon name="journal" /></span>
              <span>
                <strong>Agent requests</strong>
                <small>Review signed permission updates and revoke requests.</small>
              </span>
            </Link>
            <Link href={readyMadeHref} className="ff-agents-quick-tile">
              <span className="ff-agents-quick-icon"><Icon name="sprout" /></span>
              <span>
                <strong>Ready-made agents</strong>
                <small>Hire Weathervane or Trench Digger on testnet, or browse starter templates.</small>
              </span>
            </Link>
          </div>
        </div>
      </section>

      {/* Active vault strip */}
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
                ? `${activePermissionCount} active ${activePermissionCount === 1 ? "permission" : "permissions"} on-chain. Review protections or pair another agent anytime.`
                : "No active trading permissions on this vault yet. Pair your own agent or try a ready-made agent."
              : "Connect a wallet and create a vault when you are ready to sign limits. You can browse templates and read the hosted skill right away."}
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
            <>
              <Link href="/" className="game-btn game-btn-wood game-btn-sm">
                Select a vault
              </Link>
              <a href={HOSTED_SKILL_PATH} className="text-link small" target="_blank" rel="noreferrer">
                Read SKILL.md <Icon name="external" />
              </a>
            </>
          )}
        </div>
      </section>

      {/* Starter templates preview */}
      <section className="ff-agents-section" aria-labelledby="agents-templates-preview-title">
        <div className="ff-agents-section-head">
          <div>
            <span className="barn-kicker">STARTER TEMPLATES</span>
            <h2 id="agents-templates-preview-title">OpenCode, Claude Code, and swappable strategies</h2>
            <p className="muted">
              Every host starter begins in practice mode with shell variable placeholders and zero stored secrets.
            </p>
          </div>
          <Link href={templatesHref} className="game-btn game-btn-gold game-btn-sm">
            <Icon name="book" /> Open all templates
          </Link>
        </div>

        <div className="ff-agents-strategy-row">
          {STRATEGY_TEMPLATES.map((strategy) => (
            <article key={strategy.id} className="ff-agents-mini-card">
              <Status label={strategy.badge} kind="info" />
              <h3>{strategy.name}</h3>
              <p className="muted small">{strategy.summary}</p>
              <Link href={`${templatesHref}#${strategy.id}`} className="text-link small">
                View setup steps <Icon name="arrow" />
              </Link>
            </article>
          ))}
        </div>
      </section>

      {/* Full BYO panel with manifest networks & MCP snippets */}
      <section className="ff-agents-section" aria-label="Connect your agent setup">
        <ByoPanel vault={vault} chainId={config.id} />
      </section>

      {/* Ready-made agents preview */}
      <section className="ff-agents-section" aria-labelledby="agents-ready-made-title">
        <div className="ff-agents-section-head">
          <div>
            <span className="barn-kicker">READY-MADE AGENTS</span>
            <h2 id="agents-ready-made-title">Built-in examples you can hire on testnet</h2>
            <p className="muted">
              Want to see Frog Farm running without hosting your own runner first? Hire a ready-made agent on testnet, or compare them with the simplified starter templates.
            </p>
          </div>
          <Link href={readyMadeHref} className="game-btn game-btn-wood game-btn-sm">
            Compare ready-made agents
          </Link>
        </div>

        <div className="ff-agents-readymade-grid">
          <article className="ff-home-agent-card">
            <div className="ff-home-agent-top">
              <span className="ff-home-agent-stage">
                <SpotArt asset={art.weathervane} className="ff-home-agent-art" priority />
              </span>
              <div className="ff-home-agent-id">
                <Status label="Ready-made · 50-day trend" kind="success" />
                <h3>Weathervane</h3>
                <p>Holds 60% in the asset above its 50-day average and moves to cash when the trend breaks.</p>
              </div>
            </div>
            <div className="ff-home-agent-actions">
              <Link href={vaultHref("/farmhands", vault)} className="game-btn game-btn-wood game-btn-sm">
                Try Weathervane
              </Link>
              <Link href={vaultHref("/configure", vault)} className="text-link small">
                How it works <Icon name="arrow" />
              </Link>
              <Link href={`${templatesHref}#trend-follower`} className="text-link small">
                Simplified starter, not Weathervane
              </Link>
            </div>
          </article>

          <article className="ff-home-agent-card">
            <div className="ff-home-agent-top">
              <span className="ff-home-agent-stage">
                <SpotArt asset={art.trenchDigger} className="ff-home-agent-art" priority />
              </span>
              <div className="ff-home-agent-id">
                <Status label="Ready-made · Dip buyer" kind="success" />
                <h3>Trench Digger</h3>
                <p>Buys dips in chunks on triggers you set, with optional take profit and news pauses.</p>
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
              <Link href={`${templatesHref}#news-dip-buyer`} className="text-link small">
                Example news-dip starter
              </Link>
            </div>
          </article>
        </div>
      </section>

      <TrustStrip vault={vault} />
    </div>
  );
}

export function AgentsHubScreen() {
  const { config } = useFarm();
  const { vault } = useSelectedVault();
  const [vaultName] = useFieldName(config.id, vault);
  const stateQuery = useVaultState(config, vault);
  const activePermissionCount = stateQuery.data
    ? stateQuery.data.grants.filter((g) => isLivePermit(g, stateQuery.data.nowSeconds)).length
    : 0;

  return (
    <AgentsHubView
      config={config}
      vault={vault}
      vaultName={vaultName}
      activePermissionCount={activePermissionCount}
    />
  );
}
