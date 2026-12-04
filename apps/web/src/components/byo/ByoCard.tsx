"use client";

import Link from "next/link";
import type { ChainConfig } from "@/config/chains";
import type { DetailsAccess } from "@/lib/auth/gated";
import { Icon } from "@/components/icons";
import {
  EndStateCard,
  MoneyActions,
  MoneyTiles,
  PlanResults,
  deriveEndStateKind,
  type MoneyActionKind,
  type PlanFill,
  type VaultSummaryV1,
} from "@/components/money";
import {
  PlanStory,
  type PlanStoryAction,
  type ProofResult,
  type ReportPayloadV2,
  type VaultPlanSummary,
} from "@/components/plan";
import { ByoBadge } from "./ByoBadge";

export interface ByoCardProps {
  /** Vault summary payload from /v1/vaults/{vault}/summary (kind === "byo" plan). */
  summary: VaultSummaryV1;
  /** Latest signed v2 report payload from /heartbeat or /activity, if available. */
  latestReport?: ReportPayloadV2 | null;
  /** Browser EIP-712 proof verification result for latestReport. */
  proof?: ProofResult | null;
  /** Optional on-chain fills backing the money summary. */
  fills?: readonly PlanFill[];
  /** Deterministic unix seconds for elapsed day calculations; defaults to summary.asOf.time. */
  nowSeconds?: string;
  /** Optional chain config for explorer links in ProofPill and fills. */
  config?: ChainConfig;
  /** Optional estimated network fee shown in MoneyActions' WalletPreview strip. */
  estimatedFeeLabel?: string;
  /** Optional action tiles forwarded to PlanStory. */
  storyActions?: readonly PlanStoryAction[];
  /** Optional handler for concrete money actions on EndStateCard and MoneyActions. */
  onAction?: (kind: MoneyActionKind) => void;
  /** Optional link to the requests inbox for this vault. */
  inboxHref?: string;
  /** Optional link to pair a fresh external agent on this vault. */
  pairHref?: string;
  /** Show vault money tiles beneath PlanStory (defaults to true). */
  showMoneyTiles?: boolean;
  /** Show the standalone PlanResults breakdown card in addition to PlanStory (defaults to false to avoid duplicate PlanPath). */
  showResults?: boolean;
  /** Result of detailsAccess(withheld, session) when the latest check payload is withheld for the owner. */
  detailsAccess?: DetailsAccess;
  /** Opens the Wallet Sign-In prompt when detailsAccess is "sign-in" or "switch-account". */
  onSignIn?: () => void;
  className?: string;
}

/**
 * BYO agent card for a vault, strictly reusing the shared plan/* and money/* components.
 * Displays zero agent prose: every sentence comes from schemas/reports/catalog.json or typed on-chain fields.
 */
export function ByoCard({
  summary,
  latestReport = null,
  proof = null,
  fills,
  nowSeconds,
  config,
  estimatedFeeLabel,
  storyActions,
  onAction,
  inboxHref = "/inbox",
  pairHref = "/agents/pair",
  showMoneyTiles = true,
  showResults = false,
  detailsAccess,
  onSignIn,
  className = "",
}: ByoCardProps) {
  const plan = summary.plan;
  const endState = deriveEndStateKind(plan);
  const explorerBaseUrl = config?.chain.blockExplorers?.default.url;

  return (
    <div className={`byo-card-stack${className ? ` ${className}` : ""}`}>
      <header className="barn-hero-rail byo-card-banner">
        <ByoBadge showArt compact />
        <div className="actions">
          <Link className="game-btn game-btn-parchment game-btn-sm" href={inboxHref}>
            <Icon name="permit" /> Agent requests
          </Link>
          <Link className="text-link small" href={pairHref}>
            Pair link <Icon name="arrow" />
          </Link>
        </div>
      </header>

      {plan && (
        <PlanStory
          plan={plan as unknown as VaultPlanSummary}
          latestReport={latestReport}
          proof={proof}
          chainNote={summary.chainNote}
          nowSeconds={nowSeconds ?? summary.asOf.time}
          config={config}
          actions={storyActions}
          detailsAccess={detailsAccess}
          onSignIn={onSignIn}
        />
      )}

      {showMoneyTiles && (
        <MoneyTiles
          summary={summary}
          showHero={false}
          nowSeconds={nowSeconds ?? summary.asOf.time}
        />
      )}

      {endState && (
        <EndStateCard
          summary={summary}
          state={endState}
          onAction={onAction}
        />
      )}

      {showResults && (
        <PlanResults
          summary={summary}
          fills={fills}
          nowSeconds={nowSeconds ?? summary.asOf.time}
          explorerBaseUrl={explorerBaseUrl}
        />
      )}

      <MoneyActions
        summary={summary}
        estimatedFeeLabel={estimatedFeeLabel}
        chainName={config?.name}
        onAction={onAction}
      />
    </div>
  );
}
