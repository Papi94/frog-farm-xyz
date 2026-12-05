"use client";

import Link from "next/link";
import { useState } from "react";
import type { Address } from "viem";
import { art } from "@/art/manifest";
import { Icon } from "@/components/icons";
import { SpotArt } from "@/components/SpotArt";
import { MetricTile, MetricTileGrid, Notice, PlanPath, Status } from "@/components/ui";
import { byoChainAvailability } from "@/lib/farmhandRoster";
import { ByoBadge } from "./ByoBadge";
import {
  BYO_NO_LIABILITY_PARTS,
  OPENCODE_HEADLESS_COMMAND,
  OPENCODE_START_COMMAND,
  buildByoSetupSnippets,
  readManifestMeta,
  readManifestNetworks,
} from "./byoView";

export interface ByoPanelProps {
  /** Currently selected vault carried from FarmContext so links keep vault selection intact. */
  vault?: Address;
  /** Active chain id, used to highlight live testnet status. */
  chainId?: number;
  /** Override destination for Pair your agent CTA. */
  pairHref?: string;
  /** Override destination for Agent requests inbox CTA. */
  inboxHref?: string;
  /** Override destination for manual custom-operator limits. */
  manualHref?: string;
  className?: string;
}

type SetupTab = "opencode" | "claude" | "codex" | "manual";

/**
 * Bring Your Own Agent entry panel for the Farmhands directory and standalone BYO onboarding.
 * Displays the Mechanic portrait, canonical identity badge, 3-beat plan path, manifest-backed networks,
 * pinned frogfarm-agent setup snippets, and the mandatory no-liability notice.
 */
export function ByoPanel({
  vault,
  chainId = 296,
  pairHref,
  inboxHref,
  manualHref,
  className = "",
}: ByoPanelProps) {
  const [tab, setTab] = useState<SetupTab>("opencode");
  const [copiedTab, setCopiedTab] = useState<SetupTab | null>(null);

  const meta = readManifestMeta();
  const networks = readManifestNetworks();
  const byo = byoChainAvailability(chainId);
  const stageBadge = { label: byo.badgeLabel, kind: byo.badgeKind };
  const snippetChainId = byo.canPair ? chainId : 296;
  const snippets = buildByoSetupSnippets(vault, undefined, snippetChainId);

  const resolvedPairHref = pairHref ?? (vault ? `/agents/pair?vault=${vault}` : "/agents/pair");
  const resolvedInboxHref = inboxHref ?? (vault ? `/inbox?vault=${vault}` : "/inbox");
  const resolvedManualHref =
    manualHref ?? (vault ? `/permissions?vault=${vault}&operator=custom` : "/permissions?operator=custom");

  const activeSnippet =
    tab === "opencode"
      ? snippets.opencodeJson
      : tab === "claude"
        ? snippets.claudeMcp
        : tab === "codex"
          ? snippets.codexToml
          : snippets.manualCli;
  const activeHint =
    tab === "opencode"
      ? `Add to your project opencode.json, then start OpenCode from the same shell with ${OPENCODE_START_COMMAND}, or run ticks without the TUI using ${OPENCODE_HEADLESS_COMMAND}. Starts in practice mode with no keys needed for read tools.`
      : tab === "claude"
        ? "Add to your project .mcp.json. Starts in practice mode with no keys needed for read tools."
        : tab === "codex"
          ? "Add to your local Codex config.toml. Uses the same pinned frogfarm-agent binary over local stdio."
          : `Build ${meta.binaryName} v${meta.releaseVersion} with ${meta.goToolchain} and run the CLI directly.`;

  const copySnippet = async () => {
    if (!navigator.clipboard?.writeText) return;
    try {
      await navigator.clipboard.writeText(activeSnippet);
      setCopiedTab(tab);
      setTimeout(() => setCopiedTab(null), 1500);
    } catch {
      // Clipboard access can be unavailable in restricted contexts.
    }
  };

  return (
    <article
      className={`fh-showcase-card byo-panel${className ? ` ${className}` : ""}`}
      aria-labelledby="byo-panel-title"
    >
      <div className="fh-showcase-stage">
        <SpotArt asset={art.customAgentFarmhand} className="fh-showcase-art" priority />
        <Status label={stageBadge.label} kind={stageBadge.kind} />
      </div>

      <div className="fh-showcase-body">
        <div className="fh-showcase-head">
          <ByoBadge />
          <h3 id="byo-panel-title">Bring your own agent</h3>
          <p className="fh-showcase-lead">
            Connect OpenCode, Claude Code, Codex, or your own runner with a wallet you control. You sign the exact limits and end date in one transaction, and only your wallet can withdraw.
          </p>
        </div>

        <PlanPath
          started={{
            value: "Dedicated wallet and pairing link",
            detail: "Match the 4-word code and approve limits in one owner transaction.",
          }}
          rightNow={{
            value: "Hard-capped on-chain trading",
            detail: "Your vault checks every swap against your cap, budget, rate window, and Chainlink price check.",
          }}
          howItEnds={{
            value: "Budget used, end date, or you stop it",
            detail: "Your bought tokens stay in your vault until you withdraw.",
          }}
          activeBeat="started"
          ariaLabel="How bring your own agent works"
        />

        <div className="byo-panel-section">
          <span className="fh-qa-kicker">SUPPORTED NETWORKS · PINNED MANIFEST V{meta.releaseVersion}</span>
          <MetricTileGrid columns={2} ariaLabel="Supported networks for bring your own agent">
            {networks.map((net) => (
              <MetricTile
                key={net.chainId}
                label={`CHAIN ${net.chainId}`}
                value={net.name}
                badge={<Status label={net.statusLabel} kind={net.statusKind} />}
                compact
              >
                <p className="small muted">{net.note}</p>
              </MetricTile>
            ))}
          </MetricTileGrid>
        </div>

        <div className="byo-panel-section">
          <div className="byo-row-head">
            <span className="fh-qa-kicker">SETUP · CONNECT YOUR AGENT</span>
            <div className="actions" role="tablist" aria-label="Agent host setup">
              {(
                [
                  ["opencode", "OpenCode"],
                  ["claude", "Claude Code"],
                  ["codex", "Codex and others"],
                  ["manual", "Manual CLI"],
                ] as const
              ).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  role="tab"
                  aria-selected={tab === id}
                  className={`game-btn game-btn-sm ${tab === id ? "game-btn-gold" : "game-btn-parchment"}`}
                  onClick={() => setTab(id)}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          <p className="small muted">{activeHint}</p>

          <div className="byo-code-box">
            <pre className="ff-raw" tabIndex={0} role="region" aria-label="Agent setup snippet">
              {activeSnippet}
            </pre>
            <div className="byo-code-actions">
              <div className="actions">
                <a className="text-link small" href={`${meta.skillBasePath}/SKILL.md`} target="_blank" rel="noreferrer">
                  SKILL.md <Icon name="external" />
                </a>
                <a className="text-link small" href={`${meta.skillBasePath}/AGENTS.md`} target="_blank" rel="noreferrer">
                  AGENTS.md <Icon name="external" />
                </a>
                <a className="text-link small" href="/agents/v1/manifest.json" target="_blank" rel="noreferrer">
                  manifest.json <Icon name="external" />
                </a>
              </div>
              <button type="button" className="game-btn game-btn-parchment game-btn-sm" onClick={() => void copySnippet()}>
                <Icon name={copiedTab === tab ? "check" : "copy"} />{" "}
                {copiedTab === tab ? "Copied" : "Copy config"}
              </button>
            </div>
          </div>

          <details className="game-fine-print">
            <summary>Read the fine print · pinned skill checksums</summary>
            <div className="game-fine-print-body">
              <p className="small muted mono break">SKILL.md SHA-256: {meta.skillSha256}</p>
              <p className="small muted mono break">AGENTS.md SHA-256: {meta.agentsSha256}</p>
              <p className="small muted">Manifest status: {meta.signatureStatus} · Testnet only</p>
            </div>
          </details>
        </div>

        <Notice kind="warning">
          <div className="byo-notice-stack">
            <p>
              <strong>Your agent wallet is yours to hold and guard.</strong> {BYO_NO_LIABILITY_PARTS.custody}
            </p>
            <p>{BYO_NO_LIABILITY_PARTS.liability}</p>
            <p>
              <strong>{BYO_NO_LIABILITY_PARTS.action}</strong>
            </p>
          </div>
        </Notice>

        <div className="fh-showcase-actions">
          {byo.canPair ? (
            <Link className="game-btn game-btn-gold" href={resolvedPairHref}>
              <Icon name="permit" /> {byo.status === "live" ? "Pair your agent" : byo.ctaLabel}
            </Link>
          ) : (
            <Status label={byo.badgeLabel} kind={byo.badgeKind} />
          )}
          <Link className="game-btn game-btn-wood" href={resolvedInboxHref}>
            <Icon name="journal" /> Open agent requests
          </Link>
          {byo.canPair && (
            <Link className="text-link" href={resolvedManualHref}>
              Set limits manually <Icon name="arrow" />
            </Link>
          )}
        </div>
      </div>
    </article>
  );
}

export { ByoCard, type ByoCardProps } from "./ByoCard";
