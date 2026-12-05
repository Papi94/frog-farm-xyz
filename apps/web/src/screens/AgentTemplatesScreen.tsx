"use client";

import Link from "next/link";
import { useState } from "react";
import type { Address } from "viem";
import { art } from "@/art/manifest";
import { AgentsSubnav } from "@/components/AgentsSubnav";
import { BYO_NO_LIABILITY_NOTICE, ByoBadge } from "@/components/byo";
import { useFarm, useSelectedVault, vaultHref } from "@/components/FarmContext";
import { Icon } from "@/components/icons";
import { SpotArt } from "@/components/SpotArt";
import { TrustStrip } from "@/components/TrustStrip";
import { Notice, PageHeading, Status } from "@/components/ui";
import { getChainConfig, type ChainConfig } from "@/config/chains";
import {
  BYO_REPO_NOTE,
  BYO_TEMPLATES_README_PATH,
  HOSTED_AGENTS_PROMPT_PATH,
  HOSTED_MANIFEST_PATH,
  HOSTED_SKILL_PATH,
  STRATEGY_TEMPLATES,
  buildHostTemplates,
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
 * Templates screen (/agents/templates): cards for OpenCode and Claude Code starters
 * plus the 3 swappable strategies from examples/byo-agents, linked to the hosted skill
 * with copyable repository paths. Plain 3-step instructions; zero secrets.
 */
export function AgentTemplatesView({ config = getChainConfig(296)!, vault }: AgentTemplatesViewProps) {
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [copyAnnouncement, setCopyAnnouncement] = useState("");
  const hosts = buildHostTemplates(vault);
  const pairHref = vaultHref("/agents/pair", vault);
  const readyMadeHref = vaultHref("/farmhands", vault);
  const byo = byoChainAvailability(config.id, config.name);

  const copyText = async (id: string, text: string, label: string) => {
    const ok = await copyToClipboard(text);
    if (!ok) {
      setCopyAnnouncement(`Could not copy ${label}. Select the text to copy it.`);
      return;
    }
    setCopiedId(id);
    setCopyAnnouncement(`Copied ${label} to clipboard.`);
    setTimeout(() => setCopiedId((prev) => (prev === id ? null : prev)), 1500);
  };

  return (
    <div className="ff-agents-page">
      <div role="status" aria-live="polite" aria-atomic="true" className="sr-only">
        {copyAnnouncement}
      </div>
      <AgentsSubnav active="templates" vault={vault} chainId={config.id} chainName={config.name} />

      <PageHeading
        eyebrow="Starter templates"
        title="Template agents"
        description="Ready-to-copy setups for OpenCode and Claude Code from examples/byo-agents, plus swappable trading strategies. Every host starter begins in practice mode with shell variable placeholders and zero stored secrets."
        actions={
          <div className="actions">
            {byo.canPair ? (
              <Link href={pairHref} className="game-btn game-btn-gold">
                <Icon name="permit" /> {byo.status === "live" ? "Pair your agent" : byo.ctaLabel}
              </Link>
            ) : (
              <Status label={byo.badgeLabel} kind={byo.badgeKind} />
            )}
            <a
              href={HOSTED_SKILL_PATH}
              className="game-btn game-btn-wood"
              target="_blank"
              rel="noreferrer"
            >
              <Icon name="external" /> Read SKILL.md
            </a>
          </div>
        }
      />

      {!byo.canPair && (
        <Notice kind="info">
          <strong>{byo.badgeLabel} on {config.name}.</strong> {byo.detail}
        </Notice>
      )}

      {/* Hosted skill & examples/byo-agents anchor card */}
      <section className="ff-tpl-banner" aria-label="Hosted skill and template repository">
        <div className="ff-tpl-banner-art">
          <SpotArt asset={art.customAgentFarmhand} className="ff-tpl-pepe" priority />
        </div>
        <div className="ff-tpl-banner-body">
          <ByoBadge compact />
          <h2>Read the hosted skill first, then pick a host and a strategy</h2>
          <p className="muted">
            Both OpenCode and Claude Code templates instruct your agent to read the pinned hosted skill first. All trading limits stay enforced on-chain by your vault contract, and configs hold only environment variable names.
          </p>
          <div className="ff-tpl-link-bar">
            <a href={HOSTED_SKILL_PATH} className="ff-tpl-pill" target="_blank" rel="noreferrer">
              <Icon name="book" /> Hosted skill · /agents/v1/0.1.0/SKILL.md <Icon name="external" />
            </a>
            <a href={HOSTED_AGENTS_PROMPT_PATH} className="ff-tpl-pill" target="_blank" rel="noreferrer">
              <Icon name="journal" /> AGENTS.md <Icon name="external" />
            </a>
            <a href={HOSTED_MANIFEST_PATH} className="ff-tpl-pill" target="_blank" rel="noreferrer">
              <Icon name="shield" /> manifest.json <Icon name="external" />
            </a>
            <button
              type="button"
              className="ff-tpl-pill"
              onClick={() => void copyText("readme-path", BYO_TEMPLATES_README_PATH, "templates README path")}
              title={`Copy repo path · ${BYO_REPO_NOTE}`}
            >
              <Icon name={copiedId === "readme-path" ? "check" : "copy"} />
              <span className="mono">{BYO_TEMPLATES_README_PATH}</span>
              <span className="muted small">
                {copiedId === "readme-path" ? "Copied" : BYO_REPO_NOTE}
              </span>
            </button>
          </div>
        </div>
      </section>

      {/* Section 1: Agent host starters (OpenCode & Claude Code) */}
      <section className="ff-agents-section" aria-labelledby="tpl-hosts-heading">
        <div className="ff-agents-section-head">
          <div>
            <span className="barn-kicker">STEP 1 · PICK YOUR HOST</span>
            <h2 id="tpl-hosts-heading">OpenCode and Claude Code starters</h2>
            <p className="muted">
              Both starters attach the local frogfarm-agent MCP server in practice mode so you can check vault status and run dry ticks before going live. Template files are available in the repo; copy any path below.
            </p>
          </div>
        </div>

        <div className="ff-tpl-host-grid">
          {hosts.map((host) => {
            const dirCopyKey = `dir-${host.id}`;
            return (
              <article key={host.id} id={host.id} className="ff-tpl-host-card">
                <header className="ff-tpl-host-head">
                  <div>
                    <Status label={host.badge} kind="success" />
                    <h3>{host.name}</h3>
                    <p className="muted small">{host.summary}</p>
                  </div>
                  <button
                    type="button"
                    className="ff-tpl-file-chip"
                    onClick={() => void copyText(dirCopyKey, `${host.repoDir}/`, `${host.name} folder path`)}
                    title={`Copy folder path · ${BYO_REPO_NOTE}`}
                  >
                    <span className="mono">{host.repoDir}/</span>
                    <Icon name={copiedId === dirCopyKey ? "check" : "copy"} />
                  </button>
                </header>

                <div className="ff-tpl-file-row" aria-label={`${host.name} repository files`}>
                  {host.files.map((file) => {
                    const fileCopyKey = `file-${file.path}`;
                    return (
                      <button
                        key={file.path}
                        type="button"
                        className="ff-tpl-file-chip"
                        onClick={() => void copyText(fileCopyKey, file.path, `${file.label} path`)}
                        title={`${file.role} · ${BYO_REPO_NOTE}`}
                      >
                        <span className="mono">{file.path}</span>
                        <Icon name={copiedId === fileCopyKey ? "check" : "copy"} />
                      </button>
                    );
                  })}
                  <span className="small muted">{BYO_REPO_NOTE}</span>
                </div>

              {host.importantNote && (
                <Notice kind="warning">
                  <strong>{host.importantNote.title}:</strong> {host.importantNote.body}
                </Notice>
              )}

              <ol className="ff-tpl-steps" aria-label={`${host.name} 3-step quickstart`}>
                {host.steps.map((step) => {
                  const copyKey = `${host.id}-step-${step.number}`;
                  return (
                    <li key={step.number} className="ff-tpl-step">
                      <div className="ff-tpl-step-head">
                        <span className="home-beat-num">{step.number}</span>
                        <strong>{step.title}</strong>
                      </div>
                      <p className="muted small">{step.detail}</p>
                      {step.command && (
                        <div className="ff-tpl-cmd-box">
                          <pre className="ff-raw" tabIndex={0}>
                            {step.command}
                          </pre>
                          <button
                            type="button"
                            className="game-btn game-btn-parchment game-btn-sm ff-tpl-copy-btn"
                            onClick={() => void copyText(copyKey, step.command!, `${host.name} step ${step.number} commands`)}
                          >
                            <Icon name={copiedId === copyKey ? "check" : "copy"} />{" "}
                            {copiedId === copyKey ? "Copied" : "Copy"}
                          </button>
                        </div>
                      )}
                    </li>
                  );
                })}
                </ol>
              </article>
            );
          })}
        </div>
      </section>

      {/* Section 2: Swappable strategy templates */}
      <section className="ff-agents-section" aria-labelledby="tpl-strategies-heading">
        <div className="ff-agents-section-head">
          <div>
            <span className="barn-kicker">STEP 2 · SWAP IN A STRATEGY</span>
            <h2 id="tpl-strategies-heading">Starter strategies</h2>
            <p className="muted">
              Copy any strategy file to STRATEGY.md inside your OpenCode or Claude Code folder, or use it as a blueprint for your own rules.
            </p>
          </div>
          <Link href={readyMadeHref} className="text-link small">
            Prefer a hosted ready-made agent? <Icon name="arrow" />
          </Link>
        </div>

        <div className="ff-tpl-strategy-grid">
          {STRATEGY_TEMPLATES.map((strategy) => {
            const copyKey = `strategy-${strategy.id}`;
            return (
              <article key={strategy.id} id={strategy.id} className="ff-tpl-strategy-card">
                <div className="ff-tpl-strategy-head">
                  <Status label={strategy.badge} kind="info" />
                  <span className="ff-tpl-report-tag mono">{strategy.reportName}</span>
                </div>

                <h3>{strategy.name}</h3>
                <p className="muted small">{strategy.summary}</p>

                <dl className="ff-tpl-facts">
                  <div>
                    <dt>Cadence</dt>
                    <dd>{strategy.cadence}</dd>
                  </div>
                  <div>
                    <dt>Permissions</dt>
                    <dd>{strategy.permissions}</dd>
                  </div>
                </dl>

                <div className="ff-tpl-cmd-box">
                  <pre className="ff-raw" tabIndex={0}>
                    {strategy.copyCommand}
                  </pre>
                  <button
                    type="button"
                    className="game-btn game-btn-parchment game-btn-sm ff-tpl-copy-btn"
                    onClick={() => void copyText(copyKey, strategy.copyCommand, `${strategy.name} copy command`)}
                  >
                    <Icon name={copiedId === copyKey ? "check" : "copy"} />{" "}
                    {copiedId === copyKey ? "Copied" : "Copy"}
                  </button>
                </div>

                <div className="ff-tpl-strategy-links">
                  <button
                    type="button"
                    className="ff-tpl-file-chip"
                    onClick={() => void copyText(`path-${strategy.id}`, strategy.repoPath, `${strategy.name} file path`)}
                    title={`Copy repo path · ${BYO_REPO_NOTE}`}
                  >
                    <span className="mono">{strategy.repoPath}</span>
                    <Icon name={copiedId === `path-${strategy.id}` ? "check" : "copy"} />
                  </button>
                  <span className="small muted">{BYO_REPO_NOTE}</span>
                  {strategy.readyMadeCounterpart && (
                    <Link href={strategy.readyMadeCounterpart.href} className="text-link small">
                      {strategy.readyMadeCounterpart.label} <Icon name="arrow" />
                    </Link>
                  )}
                </div>
              </article>
            );
          })}
        </div>
      </section>

      {/* No-secrets & responsibility notice */}
      <Notice kind="warning">
        <strong>Never paste keys into chat or template files.</strong> Keep dedicated operator and reporter key files in chmod 600 paths outside your repository and pass them only via shell variables. {BYO_NO_LIABILITY_NOTICE}
      </Notice>

      <TrustStrip vault={vault} />
    </div>
  );
}

export function AgentTemplatesScreen() {
  const { config } = useFarm();
  const { vault } = useSelectedVault();
  return <AgentTemplatesView config={config} vault={vault} />;
}
