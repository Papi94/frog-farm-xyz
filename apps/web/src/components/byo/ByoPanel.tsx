"use client";

import Link from "next/link";
import { useState } from "react";
import type { Address } from "viem";
import { art } from "@/art/manifest";
import { Icon } from "@/components/icons";
import { SpotArt } from "@/components/SpotArt";
import { Status } from "@/components/ui";
import { getChainConfig } from "@/config/chains";
import {
  BYO_PROMPT_HOSTS,
  BYO_TEMPLATES_README_URL,
  HOSTED_AGENTS_PROMPT_PATH,
  HOSTED_MANIFEST_PATH,
  HOSTED_SKILL_PATH,
  HOSTED_SKILL_SOURCE_URL,
  buildByoAgentPrompt,
  buildByoQuickSteps,
  repoBlobUrl,
  repoTreeUrl,
  type ByoPromptHost,
} from "@/lib/byoTemplates";
import { BYO_AVAILABILITY, byoChainAvailability } from "@/lib/farmhandRoster";
import { ByoBadge } from "./ByoBadge";
import {
  OPENCODE_HEADLESS_COMMAND,
  OPENCODE_START_COMMAND,
  buildByoSetupSnippets,
  readManifestMeta,
} from "./byoView";

export interface ByoPanelProps {
  /** Currently selected vault carried from FarmContext so prompt and links keep vault selection intact. */
  vault?: Address;
  /** Active chain id, used to prefill the prompt and show honest manifest-backed status. */
  chainId?: number;
  /** Optional explicit chain name override. */
  chainName?: string;
  /** Override destination for the Set up link. */
  setupHref?: string;
  /** Override destination for Agent requests inbox link. */
  inboxHref?: string;
  /** Override destination for manual custom-operator limits. */
  manualHref?: string;
  /** Hide the footer link to /agents/templates when already on the Set up page. */
  showSetupLink?: boolean;
  /** False where the page already has its own gold button, so Copy prompt stays secondary. */
  primary?: boolean;
  className?: string;
}

/**
 * Single Bring Your Own Agent card used on /agents, /agents/templates, and /farmhands.
 * Leads with the 3-step path and one copyable prefilled prompt, keeps manual MCP setup behind
 * one disclosure, links every repository path to GitHub via REPO_URL, and drives practice vs
 * live wording from the served manifest's signature status.
 */
export function ByoPanel({
  vault,
  chainId = 296,
  chainName,
  setupHref,
  inboxHref,
  manualHref,
  showSetupLink = true,
  primary = true,
  className = "",
}: ByoPanelProps) {
  const [host, setHost] = useState<ByoPromptHost>("claude-code");
  const [copiedPrompt, setCopiedPrompt] = useState(false);
  const [copiedKey, setCopiedKey] = useState(false);

  const meta = readManifestMeta();
  const resolvedChainName = chainName ?? getChainConfig(chainId)?.name ?? "Hedera testnet";
  const byo = byoChainAvailability(chainId, resolvedChainName);
  const promptChainId = byo.canPair ? chainId : 296;
  const promptNetworkName = byo.canPair ? resolvedChainName : "Hedera testnet";
  const prompt = buildByoAgentPrompt({ vault, chainName: promptNetworkName });
  const steps = buildByoQuickSteps();
  const activeHost = BYO_PROMPT_HOSTS.find((item) => item.id === host) ?? BYO_PROMPT_HOSTS[0];
  const snippets = buildByoSetupSnippets(vault, undefined, promptChainId);

  const resolvedSetupHref = setupHref ?? (vault ? `/agents/templates?vault=${vault}` : "/agents/templates");
  const resolvedInboxHref = inboxHref ?? (vault ? `/inbox?vault=${vault}` : "/inbox");
  const resolvedManualHref =
    manualHref ?? (vault ? `/permissions?vault=${vault}&operator=custom` : "/permissions?operator=custom");

  const manualSnippet =
    host === "opencode"
      ? snippets.opencodeJson
      : host === "claude-code"
        ? snippets.claudeMcp
        : snippets.codexToml;

  const copyPrompt = async () => {
    if (!navigator.clipboard?.writeText) return;
    try {
      await navigator.clipboard.writeText(prompt);
      setCopiedPrompt(true);
      setTimeout(() => setCopiedPrompt(false), 1500);
    } catch {
      // Clipboard access can be unavailable in restricted contexts.
    }
  };

  const copyReleaseKey = async () => {
    if (!meta.releaseKeyFingerprint || !navigator.clipboard?.writeText) return;
    try {
      await navigator.clipboard.writeText(meta.releaseKeyFingerprint);
      setCopiedKey(true);
      setTimeout(() => setCopiedKey(false), 1500);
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
        <Status label={byo.status === "live" && byo.liveTrading ? "Live on 2 testnets" : byo.badgeLabel} kind={byo.badgeKind} />
      </div>

      <div className="fh-showcase-body">
        <div className="fh-showcase-head">
          <ByoBadge />
          <h2 id="byo-panel-title">Bring your own agent</h2>
          <p className="fh-showcase-lead">
            Your money stays in your vault. Only you can withdraw or change limits.
          </p>
          <p className="small muted">{BYO_AVAILABILITY}</p>
        </div>

        <ol className="ff-agents-steps" aria-label="Three steps to set up your own agent">
          {steps.map((item) => (
            <li key={item.step} className="ff-agents-step">
              <span className="home-beat-num">{item.step}</span>
              <div>
                <strong>{item.title}</strong>
                <p>{item.text}</p>
              </div>
            </li>
          ))}
        </ol>

        <div className="byo-panel-section">
          <div className="byo-row-head">
            <span className="fh-qa-kicker">STEP 1 · PASTE ONE PROMPT</span>
            <div className="actions" role="tablist" aria-label="Agent host">
              {BYO_PROMPT_HOSTS.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  aria-selected={host === item.id}
                  className={`game-btn game-btn-sm ${host === item.id ? "game-btn-pine" : "game-btn-parchment"}`}
                  onClick={() => setHost(item.id)}
                >
                  {item.label}
                </button>
              ))}
            </div>
          </div>

          <p className="small muted">{activeHost.hint}</p>

          <div className="byo-code-box">
            <pre className="ff-raw" tabIndex={0} role="region" aria-label="Agent setup prompt">
              {prompt}
            </pre>
            <div className="byo-code-actions">
              <div className="actions">
                <a className="text-link small" href={HOSTED_SKILL_PATH} target="_blank" rel="noreferrer">
                  SKILL.md <Icon name="external" />
                </a>
                <a className="text-link small" href={HOSTED_SKILL_SOURCE_URL} target="_blank" rel="noreferrer">
                  View source on GitHub <Icon name="external" />
                </a>
                <a className="text-link small" href={BYO_TEMPLATES_README_URL} target="_blank" rel="noreferrer">
                  README on GitHub <Icon name="external" />
                </a>
              </div>
              <button type="button" className={`game-btn ${primary ? "game-btn-gold" : "game-btn-wood"} game-btn-sm`} onClick={() => void copyPrompt()}>
                <Icon name={copiedPrompt ? "check" : "copy"} />{" "}
                {copiedPrompt ? "Copied" : "Copy prompt"}
              </button>
            </div>
          </div>

          {meta.releaseKeyFingerprint && (
            <p className="small muted" data-byo-release-key="signed">
              Release key: <code className="mono break">{meta.releaseKeyFingerprint}</code>. Your agent will ask you to
              check it matches.{" "}
              <button type="button" className="text-link small" onClick={() => void copyReleaseKey()}>
                <Icon name={copiedKey ? "check" : "copy"} /> {copiedKey ? "Copied" : "Copy key"}
              </button>
            </p>
          )}

          <details className="game-fine-print">
            <summary>Manual setup, templates, and checksums</summary>
            <div className="game-fine-print-body stack">
              <p className="small muted">
                Prefer to wire the MCP server yourself? Follow the{" "}
                <a className="text-link" href={BYO_TEMPLATES_README_URL} target="_blank" rel="noreferrer">
                  setup README on GitHub <Icon name="external" />
                </a>{" "}
                or browse the{" "}
                <a
                  className="text-link"
                  href={repoTreeUrl("examples/byo-agents/claude-code")}
                  target="_blank"
                  rel="noreferrer"
                >
                  Claude Code folder <Icon name="external" />
                </a>{" "}
                and{" "}
                <a
                  className="text-link"
                  href={repoTreeUrl("examples/byo-agents/opencode")}
                  target="_blank"
                  rel="noreferrer"
                >
                  OpenCode folder <Icon name="external" />
                </a>
                .
              </p>
              <p className="small muted">
                OpenCode: start from the same shell with <code className="mono">{OPENCODE_START_COMMAND}</code> or run headless ticks with{" "}
                <code className="mono">{OPENCODE_HEADLESS_COMMAND}</code>. Claude Code: run{" "}
                <code className="mono">claude</code> or <code className="mono">{'claude -p "Run one tick."'}</code>.
              </p>
              <div className="byo-code-box">
                <pre className="ff-raw" tabIndex={0} role="region" aria-label="Manual MCP configuration">
                  {manualSnippet}
                </pre>
              </div>
              <div className="actions">
                <a className="text-link small" href={repoBlobUrl("examples/byo-agents/claude-code/.mcp.json")} target="_blank" rel="noreferrer">
                  .mcp.json <Icon name="external" />
                </a>
                <a className="text-link small" href={repoBlobUrl("examples/byo-agents/opencode/opencode.json")} target="_blank" rel="noreferrer">
                  opencode.json <Icon name="external" />
                </a>
                <a className="text-link small" href={HOSTED_AGENTS_PROMPT_PATH} target="_blank" rel="noreferrer">
                  AGENTS.md <Icon name="external" />
                </a>
                <a className="text-link small" href={HOSTED_MANIFEST_PATH} target="_blank" rel="noreferrer">
                  manifest.json <Icon name="external" />
                </a>
              </div>
              <p className="small muted mono break">SKILL.md SHA-256: {meta.skillSha256}</p>
              <p className="small muted mono break">AGENTS.md SHA-256: {meta.agentsSha256}</p>
              <p className="small muted">
                Manifest v{meta.releaseVersion} · {meta.isSignedRelease ? "signed" : "practice only"} · Testnet only
              </p>
            </div>
          </details>
        </div>

        <div className="fh-showcase-actions">
          {showSetupLink && (
            <Link className="game-btn game-btn-wood" href={resolvedSetupHref}>
              <Icon name="book" /> Set up and strategies
            </Link>
          )}
          <Link className="game-btn game-btn-parchment" href={resolvedInboxHref}>
            <Icon name="journal" /> Requests
          </Link>
          {byo.canPair && (
            <Link className="text-link small" href={resolvedManualHref}>
              Set limits manually <Icon name="arrow" />
            </Link>
          )}
        </div>
      </div>
    </article>
  );
}

export { ByoCard, type ByoCardProps } from "./ByoCard";
