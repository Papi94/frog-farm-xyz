"use client";

import Link from "next/link";
import { NoVaultGuard } from "@/components/NoVaultGuard";
import type { Address } from "viem";
import { AgentsSubnav } from "@/components/AgentsSubnav";
import { ByoPanel } from "@/components/byo";
import { useFarm, useSelectedVault, vaultHref } from "@/components/FarmContext";
import { Icon } from "@/components/icons";
import { Notice, PageHeading, Status } from "@/components/ui";
import { getChainConfig, type ChainConfig } from "@/config/chains";
import {
  BYO_RELEASE_SIGNED,
  BYO_TEMPLATES_DIR_URL,
  BYO_TEMPLATES_README_URL,
  HOSTED_SKILL_PATH,
  HOSTED_SKILL_SOURCE_URL,
  STRATEGY_TEMPLATES,
} from "@/lib/byoTemplates";
import { byoChainAvailability } from "@/lib/farmhandRoster";

export interface AgentTemplatesViewProps {
  config?: ChainConfig;
  vault?: Address;
}

/**
 * Copies text only when the browser exposes `navigator.clipboard.writeText` and it resolves.
 * Returns false when clipboard access is unavailable or denied so callers never falsely report "Copied".
 */
export async function copyToClipboard(
  text: string,
  clipboard: Pick<Clipboard, "writeText"> | undefined = typeof navigator !== "undefined" ? navigator.clipboard : undefined,
): Promise<boolean> {
  if (!clipboard?.writeText) return false;
  try {
    await clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

/**
 * Set up page (/agents/templates): the 3-step prompt setup card with manual setup behind a disclosure,
 * plus 3 compact starter strategy cards linking straight to GitHub.
 */
export function AgentTemplatesView({ config = getChainConfig(296)!, vault }: AgentTemplatesViewProps) {
  const readyMadeHref = vaultHref("/farmhands", vault);
  const byo = byoChainAvailability(config.id, config.name);

  return (
    <div className="ff-agents-page">
      <AgentsSubnav active="templates" vault={vault} chainId={config.id} chainName={config.name} />

      <PageHeading
        eyebrow="Bring your own agent"
        title="Set up your agent"
        description={
          BYO_RELEASE_SIGNED
            ? "Paste one prompt into your agent, open the pairing link it builds, and start in practice before going live."
            : "Paste one prompt into your agent, open the pairing link it builds, and review practice ticks."
        }
        actions={
          <div className="actions">
            <a href={HOSTED_SKILL_PATH} className="game-btn game-btn-wood" target="_blank" rel="noreferrer">
              <Icon name="external" /> SKILL.md
            </a>
            <a href={HOSTED_SKILL_SOURCE_URL} className="game-btn game-btn-wood" target="_blank" rel="noreferrer">
              <Icon name="book" /> View source on GitHub
            </a>
            {vault && byo.canPair && (
              <Link href={vaultHref("/agents/pair", vault)} className="game-btn game-btn-wood" data-templates-pair-link>
                <Icon name="permit" /> Open the pairing page
              </Link>
            )}
          </div>
        }
      />

      {!byo.canPair && (
        <Notice kind="info">
          <strong>{byo.badgeLabel} on {config.name}.</strong> {byo.detail}
        </Notice>
      )}

      <section className="ff-agents-section" aria-label="Three-step setup">
        <ByoPanel vault={vault} chainId={config.id} chainName={config.name} showSetupLink={false} />
      </section>

      <section className="ff-agents-section" aria-labelledby="tpl-strategies-heading">
        <div className="ff-agents-section-head">
          <div>
            <span className="barn-kicker">STARTER STRATEGIES</span>
            <h2 id="tpl-strategies-heading">Starter strategies on GitHub</h2>
          </div>
          <div className="actions">
            <a href={BYO_TEMPLATES_DIR_URL} className="text-link small" target="_blank" rel="noreferrer">
              Browse examples on GitHub <Icon name="external" />
            </a>
            <Link href={readyMadeHref} className="text-link small">
              Ready-made agents <Icon name="arrow" />
            </Link>
          </div>
        </div>

        <div className="ff-tpl-strategy-grid">
          {STRATEGY_TEMPLATES.map((strategy) => (
            <article key={strategy.id} id={strategy.id} className="ff-tpl-strategy-card">
              <div className="ff-tpl-strategy-head">
                <Status label={strategy.badge} kind="info" />
              </div>

              <h3>{strategy.name}</h3>
              <p className="muted small">{strategy.oneLine}</p>

              <div className="ff-tpl-strategy-links">
                <a
                  href={strategy.githubUrl}
                  className="game-btn game-btn-parchment game-btn-sm"
                  target="_blank"
                  rel="noreferrer"
                >
                  View on GitHub <Icon name="external" />
                </a>
                {strategy.readyMadeCounterpart && (
                  <Link href={strategy.readyMadeCounterpart.href} className="text-link small">
                    {strategy.readyMadeCounterpart.label} <Icon name="arrow" />
                  </Link>
                )}
              </div>

              <details className="game-fine-print">
                <summary>Cadence and permissions</summary>
                <div className="game-fine-print-body stack">
                  <p className="small muted">{strategy.summary}</p>
                  <dl className="ff-tpl-facts">
                    <div>
                      <dt>Report name</dt>
                      <dd className="mono">{strategy.reportName}</dd>
                    </div>
                    <div>
                      <dt>Cadence</dt>
                      <dd>{strategy.cadence}</dd>
                    </div>
                    <div>
                      <dt>Permissions</dt>
                      <dd>{strategy.permissions}</dd>
                    </div>
                  </dl>
                  <p className="small muted mono">{strategy.copyCommand}</p>
                  <a href={BYO_TEMPLATES_README_URL} className="text-link small" target="_blank" rel="noreferrer">
                    Full setup README on GitHub <Icon name="external" />
                  </a>
                </div>
              </details>
            </article>
          ))}
        </div>
      </section>
    </div>
  );
}

export function AgentTemplatesScreen() {
  const { config } = useFarm();
  const { vault } = useSelectedVault();
  return (
    <NoVaultGuard before={<AgentsSubnav active="templates" vault={vault} chainId={config.id} chainName={config.name} />}>
      <AgentTemplatesView config={config} vault={vault} />
    </NoVaultGuard>
  );
}
