"use client";

import { useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useState } from "react";
import { isAddress, type Address, type Hex } from "viem";
import { useConfig, usePublicClient, useSwitchChain } from "wagmi";
import { getConnection, sendTransaction } from "wagmi/actions";
import { art } from "@/art/manifest";
import { AgentsSubnav } from "@/components/AgentsSubnav";
import {
  BYO_WORST_CASE_LINE,
  ByoBadge,
  IndexedProposalsList,
  TightenLimitsForm,
  describeBlockCode,
  dismissedStorageKey,
  extractFragmentInput,
  formatByoGrantDetails,
  formatGrantEndDate,
  formatProposalHeadline,
  formatProposalKindLabel,
  isWalletRejectionError,
  parseDismissedIds,
  proposalDismissId,
  renderProposalReasonView,
  resolveAssetsForPayload,
  riskStatusKind,
  type ByoAssetSummary,
  type InboxFeedState,
} from "@/components/byo";
import { useFarm, useFarmVaults, vaultHref } from "@/components/FarmContext";
import { Icon } from "@/components/icons";
import { usePendingRequests } from "@/components/PendingRequestsContext";
import { FlowDoneScene, FlowInFlightCard, FlowRevertedCard, FlowUnconfirmedCard } from "@/components/SignedFlowState";
import {
  AddressText,
  Kv,
  MetricTile,
  MetricTileGrid,
  Notice,
  PageHeading,
  Status,
  WalletPreview,
} from "@/components/ui";
import { FieldLoading } from "@/components/VaultGate";
import { useWalletSessionContext } from "@/components/WalletSessionContext";
import type { ChainConfig } from "@/config/chains";
import type { SupportedChainId } from "@/config/wagmi";
import type { WalletSessionState } from "@/lib/auth/session";
import {
  ByoError,
  decodeFragment,
  encodeProposalRequestFragment,
  type GrantFields,
  type ProposalPayload,
} from "@/lib/byo/bundle";
import { reviewProposalFragment, type GrantTightening, type ReviewContext } from "@/lib/byo/proposal";
import type { BlockCode, Risk } from "@/lib/byo/risk";
import { checkLinkTime, verifyProposalRequest, type VerifiedProposal } from "@/lib/byo/verify";
import { errorMessage } from "@/lib/errors";
import { shortAddress } from "@/lib/format";
import { useLocalStorage, useTx } from "@/lib/hooks";
import {
  describeProposalStatus,
  useVaultProposals,
  type ProposalStatus,
  type ProposalsPageProposal,
} from "@/lib/indexer/proposals";
import { txFlowPhase, txHashOf } from "@/lib/journey";
import { estimateNetworkFee } from "@/lib/networkFee";
import { same } from "@/lib/reports/envelopes";
import type { TxState } from "@/lib/tx";

export type InboxReviewState =
  | { kind: "empty" }
  | { kind: "dismissed"; proposalId: string; headline: string; verified: VerifiedProposal }
  | { kind: "blocked"; code: BlockCode; verified?: VerifiedProposal }
  | {
      kind: "preview-only";
      verified: VerifiedProposal;
      reason: "connect-wallet" | "switch-network";
      notice: string;
      assets?: ByoAssetSummary;
      nowSeconds: bigint;
    }
  | {
      kind: "ready";
      verified: VerifiedProposal;
      risk: Risk;
      stateChanged: boolean;
      blockNumber: bigint;
      transaction: { chainId: number; account: Address; to: Address; data: Hex; value: 0n };
      effectiveGrant?: GrantFields;
      assets?: ByoAssetSummary;
      tightened?: GrantTightening;
      nowSeconds: bigint;
    };

export interface InboxViewProps {
  config: ChainConfig;
  account?: Address;
  canSign: boolean;
  fragmentInput: string;
  onFragmentSubmit: (raw: string) => void;
  loading: boolean;
  review: InboxReviewState;
  estimatedFeeLabel?: string;
  txState: TxState;
  txCancelled: boolean;
  onApplyTightening: (limits: GrantTightening | undefined) => void;
  onSign: () => void;
  onDismiss: () => void;
  onUndoDismiss: () => void;
  onResetTx?: () => void;
  onRetry?: () => void;
  onSwitchNetwork?: (chainId: number) => void;
  /** Allows tests or story views to open the Tighten editor by default. */
  defaultTightenOpen?: boolean;
  /** Optional indexer-backed proposals feed state (U6). When omitted, shows only the U5 link flow. */
  inboxFeed?: InboxFeedState;
  vaultOptions?: readonly Address[];
  selectedVault?: Address;
  onSelectVault?: (vault: Address) => void;
  selectedProposalId?: string;
  selectedProposalAdvisoryStatus?: ProposalStatus;
  dismissedIds?: readonly string[];
  walletSession?: WalletSessionState;
  otherChainPending?: ReadonlyArray<{ chainId: number; chainName: string; count: number; vault: Address }>;
  onOpenIndexedProposal?: (item: ProposalsPageProposal) => void;
  onClearLoadedRequest?: () => void;
  onRefreshFeed?: () => void;
  onLoadMoreFeed?: () => void;
  onOpenSignIn?: () => void;
}

/**
 * Pure, props-driven BYO agent request review view.
 * Decodes and verifies requests strictly through lib/byo; renders typed fields and catalog reasons only.
 */
export function InboxView({
  config,
  account,
  canSign,
  fragmentInput,
  onFragmentSubmit,
  loading,
  review,
  estimatedFeeLabel,
  txState,
  txCancelled,
  onApplyTightening,
  onSign,
  onDismiss,
  onUndoDismiss,
  onResetTx,
  onRetry,
  onSwitchNetwork,
  defaultTightenOpen = false,
  inboxFeed,
  vaultOptions,
  selectedVault,
  onSelectVault,
  selectedProposalId,
  selectedProposalAdvisoryStatus,
  dismissedIds,
  walletSession,
  otherChainPending,
  onOpenIndexedProposal,
  onClearLoadedRequest,
  onRefreshFeed,
  onLoadMoreFeed,
  onOpenSignIn,
}: InboxViewProps) {
  const [pasteText, setPasteText] = useState(fragmentInput);
  const [tightenOpen, setTightenOpen] = useState(defaultTightenOpen);
  const [confirmedStateDrift, setConfirmedStateDrift] = useState(false);
  const [dangerInput, setDangerInput] = useState("");

  const phase = txFlowPhase(txState);
  const txHash = txHashOf(txState);

  const handlePasteSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    setConfirmedStateDrift(false);
    setDangerInput("");
    onFragmentSubmit(pasteText);
  };

  const renderPasteForm = (compact = false, label?: string) => (
    <form className={`byo-paste-form${compact ? " byo-paste-form--compact" : ""}`} onSubmit={handlePasteSubmit}>
      <label className="field">
        <span>{label ?? (compact ? "Paste another agent request link" : "Agent request link")}</span>
        <textarea
          className="input mono byo-link-textarea"
          rows={compact ? 2 : 3}
          placeholder="https://frogfarm.xyz/inbox/#..."
          value={pasteText}
          onChange={(e) => setPasteText(e.target.value)}
        />
        <small className="muted">
          Request links stay in your browser fragment. Frog Farm verifies the signature and rebuilds the exact on-chain call locally.
        </small>
      </label>
      <div className="actions">
        <button type="submit" className="game-btn game-btn-gold game-btn-sm" disabled={!pasteText.trim()}>
          <Icon name="shield" /> Verify request link
        </button>
        <Link className="text-link small" href="/agents/pair">
          Pair an agent <Icon name="arrow" />
        </Link>
      </div>
    </form>
  );

  return (
    <div className="fh-page-stack byo-screen">
      <PageHeading
        eyebrow="Bring your own agent"
        title="Agent requests"
        description="Review permission changes or stop requests sent by your own agent. Tighten limits downward or dismiss without signing."
        actions={
          <Link className="game-btn game-btn-parchment game-btn-sm" href="/agents/pair">
            <Icon name="permit" /> Pair your agent
          </Link>
        }
      />

      {config.routeUnavailable && <Notice kind="warning">{config.routeUnavailable}</Notice>}

      {otherChainPending && otherChainPending.length > 0 && (
        <Notice kind="info">
          <div className="ff-inbox-crosschain-row">
            <span>
              Pending agent requests are waiting on{" "}
              {otherChainPending
                .map((entry) => `${entry.chainName} · ${entry.count}`)
                .join(", ")}
              .
            </span>
            {onSwitchNetwork && (
              <div className="actions">
                {otherChainPending.map((entry) => (
                  <button
                    key={entry.chainId}
                    type="button"
                    className="game-btn game-btn-wood game-btn-sm"
                    onClick={() => onSwitchNetwork(entry.chainId)}
                  >
                    Use {entry.chainName}
                  </button>
                ))}
              </div>
            )}
          </div>
        </Notice>
      )}

      {(loading || review.kind !== "empty") && inboxFeed && (
        <div className="ff-inbox-active-bar">
          {onClearLoadedRequest && (
            <button
              type="button"
              className="game-btn game-btn-parchment game-btn-sm"
              onClick={onClearLoadedRequest}
            >
              Back to all requests
            </button>
          )}
          {selectedProposalAdvisoryStatus && selectedProposalAdvisoryStatus !== "pending" && (
            <span className="small muted">
              Advisory indexer status: {describeProposalStatus(selectedProposalAdvisoryStatus).label}. Browser verification below checks the signature and live chain state directly.
            </span>
          )}
        </div>
      )}

      {loading ? (
        <section className="barn-hero-card">
          <div className="byo-section-body">
            <FieldLoading label="Verifying request signature and checking latest vault state" />
          </div>
        </section>
      ) : review.kind === "empty" ? (
        inboxFeed ? (
          <>
            <IndexedProposalsList
              config={config}
              feed={inboxFeed}
              vaultOptions={vaultOptions}
              selectedVault={selectedVault}
              onSelectVault={onSelectVault}
              selectedProposalId={selectedProposalId}
              dismissedIds={dismissedIds}
              walletSession={walletSession}
              onOpenProposal={(item) => onOpenIndexedProposal?.(item)}
              onRefresh={onRefreshFeed}
              onLoadMore={onLoadMoreFeed}
              onOpenSignIn={onOpenSignIn}
            />
            <section className="barn-hero-card ff-inbox-paste-card" data-byo-state="paste">
              <header className="barn-hero-rail">
                <span className="eyebrow">Direct request link</span>
                <span className="badge">Local verification</span>
              </header>
              <div className="byo-section-body">
                <p className="small muted">
                  Have a link printed by your agent? Paste it below to verify its signature and review it directly in your browser.
                </p>
                {renderPasteForm(true, "Agent request link")}
              </div>
            </section>
          </>
        ) : (
          <section className="barn-hero-card" data-byo-state="empty">
            <header className="barn-hero-rail">
              <ByoBadge showArt compact />
              <span className="badge">{config.name}</span>
            </header>
            <div className="byo-section-body">
              <p className="small">
                No agent request link is loaded right now. Open a request link printed by your agent, or paste it below to verify and review.
              </p>
              {renderPasteForm(false)}
            </div>
          </section>
        )
      ) : review.kind === "dismissed" ? (
        <section className="barn-hero-card" data-byo-state="dismissed">
          <header className="barn-hero-rail">
            <ByoBadge showArt compact />
            <Status label="Dismissed" kind="neutral" />
          </header>
          <div className="byo-section-body">
            <Notice kind="info">
              <strong>Request dismissed in this browser.</strong> Nothing was signed and no transaction was sent.
            </Notice>
            <p className="small muted">{review.headline}</p>
            <div className="actions">
              <button type="button" className="game-btn game-btn-parchment game-btn-sm" onClick={onUndoDismiss}>
                Review this request again
              </button>
              <Link className="text-link small" href={vaultHref("/vault", review.verified.proposal.vault)}>
                Back to your vault <Icon name="arrow" />
              </Link>
            </div>
            <details className="game-fine-print">
              <summary>Paste a different request link</summary>
              <div className="game-fine-print-body">{renderPasteForm(true)}</div>
            </details>
          </div>
        </section>
      ) : review.kind === "blocked" ? (
        (() => {
          const info = describeBlockCode(review.code);
          return (
            <section
              className="barn-hero-card byo-blocked-card"
              data-byo-state={info.isTampered ? "tampered" : "blocked"}
              data-block-code={review.code}
            >
              <header className="barn-hero-rail">
                <ByoBadge showArt compact />
                <Status label="Blocked" kind="danger" />
              </header>
              <div className="byo-section-body">
                <Notice kind="danger">
                  <strong>{info.heading}</strong> {info.detail}
                </Notice>

                <div className="actions">
                  {review.code === "owner-mismatch" && (
                    <Link className="game-btn game-btn-wood game-btn-sm" href="/connect">
                      <Icon name="wallet" /> Connect owner wallet
                    </Link>
                  )}
                  {review.code === "chain-mismatch" && onSwitchNetwork && (
                    <button
                      type="button"
                      className="game-btn game-btn-wood game-btn-sm"
                      onClick={() => onSwitchNetwork(296)}
                    >
                      Use Hedera testnet
                    </button>
                  )}
                  {review.code === "state-unavailable" && onRetry && (
                    <button type="button" className="game-btn game-btn-wood game-btn-sm" onClick={onRetry}>
                      Try again
                    </button>
                  )}
                  <Link className="text-link small" href="/farmhands">
                    Back to Farmhands <Icon name="arrow" />
                  </Link>
                </div>

                <details className="game-fine-print">
                  <summary>Try a different request link</summary>
                  <div className="game-fine-print-body">{renderPasteForm(true)}</div>
                </details>
              </div>
            </section>
          );
        })()
      ) : review.kind === "preview-only" ? (
        (() => {
          const { verified, assets, nowSeconds } = review;
          const headline = formatProposalHeadline(verified.payload, assets);
          const reasonView = renderProposalReasonView(verified.payload.reason);
          return (
            <section className="barn-hero-card" data-byo-state={`preview-${review.reason}`}>
              <header className="barn-hero-rail">
                <ByoBadge showArt compact />
                <div className="actions">
                  <span className="badge">{formatProposalKindLabel(verified.payload.kind)}</span>
                  <Status label="Wallet needed" kind="info" />
                </div>
              </header>
              <div className="byo-section-body">
                <Notice kind="warning">{review.notice}</Notice>
                <h2>{headline}</h2>
                {reasonView && (
                  <p className="small muted">
                    {reasonView.isCustomCode ? <code className="plan-watch-code">{reasonView.text}</code> : reasonView.text}
                  </p>
                )}
                {verified.payload.kind !== "permit.revoke" && (
                  (() => {
                    const details = formatByoGrantDetails(verified.payload.grant, assets, nowSeconds);
                    return (
                      <MetricTileGrid columns={4} ariaLabel="Requested limits preview">
                        <MetricTile label="TRADE PAIR" value={details.pairLabel} compact />
                        <MetricTile label="MAX PER TRADE" value={details.maxPerTradeLabel} compact />
                        <MetricTile label="TOTAL BUDGET" value={details.totalBudgetLabel} compact />
                        <MetricTile label="RATE AND END" value={details.rateLabel} compact>
                          <p className="small muted">{details.endDateLabel}</p>
                        </MetricTile>
                      </MetricTileGrid>
                    );
                  })()
                )}
                <div className="actions">
                  {review.reason === "connect-wallet" ? (
                    <Link className="game-btn game-btn-gold" href="/connect">
                      <Icon name="wallet" /> Connect owner wallet
                    </Link>
                  ) : (
                    onSwitchNetwork && (
                      <button
                        type="button"
                        className="game-btn game-btn-gold"
                        onClick={() => onSwitchNetwork(verified.chainId)}
                      >
                        Use {config.name}
                      </button>
                    )
                  )}
                  <button type="button" className="game-btn game-btn-parchment game-btn-sm" onClick={onDismiss}>
                    Dismiss
                  </button>
                </div>
              </div>
            </section>
          );
        })()
      ) : (
        /* READY REQUEST CARD */
        (() => {
          const {
            verified,
            risk,
            stateChanged,
            blockNumber,
            transaction,
            effectiveGrant,
            assets,
            tightened,
            nowSeconds,
          } = review;

          const { proposal, payload } = verified;
          const canTighten = payload.kind !== "permit.revoke" && Boolean(effectiveGrant && assets);
          const effectivePayload: ProposalPayload =
            payload.kind !== "permit.revoke" && effectiveGrant
              ? { ...payload, grant: effectiveGrant }
              : payload;
          const headline = formatProposalHeadline(effectivePayload, assets);
          const reasonView = renderProposalReasonView(payload.reason);
          const isReporterSigned = !same(proposal.proposer, proposal.operator);
          const isDangerous = risk === "Dangerous";
          const dangerConfirmed = !isDangerous || dangerInput.trim().toLowerCase() === "i understand";
          const driftConfirmed = !stateChanged || confirmedStateDrift;
          const readyToSign = canSign && driftConfirmed && dangerConfirmed && phase === "editing";
          const showTighten = canTighten && (tightenOpen || isDangerous || Boolean(tightened));

          const grantDetails =
            effectiveGrant && assets ? formatByoGrantDetails(effectiveGrant, assets, nowSeconds) : undefined;

          const whatThisDoes =
            payload.kind === "permit.revoke"
              ? "Stops your own agent from making any more trades on this vault. Your tokens stay in your vault."
              : payload.kind === "permit.change" && grantDetails
                ? `Replaces the old trading permission and sets ${grantDetails.pairLabel} limits to ${grantDetails.maxPerTradeLabel} per trade and ${grantDetails.totalBudgetLabel} total through ${grantDetails.endDayOnly}.`
                : grantDetails
                  ? `Lets your own agent spend up to ${grantDetails.totalBudgetLabel} trading ${grantDetails.pairLabel} through ${grantDetails.endDayOnly}.`
                  : "Updates your own agent trading permissions on your vault.";

          const finePrintRows: [string, string][] = [
            ["Vault", proposal.vault],
            ["Request kind", payload.kind],
            ["Request nonce", proposal.nonce.toString()],
            ["Agent operator", proposal.operator],
            ["Signed by", isReporterSigned ? `Authorized reporter · ${proposal.proposer}` : `Operator · ${proposal.proposer}`],
            ["Prepared at block", proposal.basedOnBlock.toString()],
            ["Checked at block", blockNumber.toString()],
            ["State check", stateChanged ? "Changed since agent asked" : "Unchanged since agent asked"],
            ["State hash", proposal.stateHash],
            ...(payload.kind === "permit.change"
              ? ([["Replaced permissions", payload.replaceGrantIds.map((id) => id.toString()).join(", ")]] as [string, string][])
              : []),
            ...(payload.kind === "permit.revoke"
              ? ([["Permissions stopped", payload.grantIds.map((id) => id.toString()).join(", ")]] as [string, string][])
              : []),
            ["Proposal digest", verified.digest],
            ["Calldata size", `${(transaction.data.length - 2) / 2} bytes`],
            ["Signer", account ?? "Not connected"],
          ];

          if (phase === "in-flight") {
            return (
              <FlowInFlightCard
                config={config}
                status={txState.status === "pending" ? "pending" : "signing"}
                hash={txHash}
                artwork={art.customAgentFarmhand}
                title={
                  payload.kind === "permit.revoke"
                    ? "Stopping your own agent on-chain…"
                    : "Applying your updated agent limits on-chain…"
                }
              />
            );
          }

          if (phase === "confirmed") {
            return (
              <FlowDoneScene
                config={config}
                hash={txHash}
                eyebrow="Request confirmed on-chain"
                title={
                  payload.kind === "permit.revoke"
                    ? "Your own agent is stopped"
                    : "Agent limits updated on-chain"
                }
                artwork={art.customAgentFarmhand}
                summary={
                  <p>
                    {payload.kind === "permit.revoke"
                      ? "Your own agent cannot place any more swaps under those permissions. Your tokens remain in your vault until you withdraw."
                      : `${headline}. Only your wallet can withdraw.`}
                  </p>
                }
                primary={{ label: "Back to your vault", href: vaultHref("/vault", proposal.vault) }}
                secondary={{ label: "Pair another link", href: vaultHref("/agents/pair", proposal.vault) }}
              />
            );
          }

          if (phase === "unconfirmed" && txHash) {
            return (
              <FlowUnconfirmedCard
                config={config}
                hash={txHash}
                detail={txState.status === "unconfirmed" ? txState.error : undefined}
                onCheckAgain={() => onRetry?.()}
                fallback={{ label: "Open your vault", href: vaultHref("/vault", proposal.vault) }}
              />
            );
          }

          if (phase === "reverted") {
            return (
              <FlowRevertedCard
                config={config}
                hash={txHash}
                error={txState.status === "failed" ? txState.error : "Transaction reverted on-chain."}
                onReset={() => onResetTx?.()}
                resetLabel="Back to request"
              />
            );
          }

          return (
            <section
              className="barn-hero-card"
              data-byo-state="ready"
              data-byo-risk={risk}
              data-state-changed={stateChanged ? "true" : "false"}
            >
              <header className="barn-hero-rail">
                <ByoBadge showArt compact />
                <div className="actions">
                  <span className="badge">{formatProposalKindLabel(payload.kind)}</span>
                  {stateChanged && <Status label="Vault changed" kind="warning" />}
                  <Status label={risk} kind={riskStatusKind(risk)} />
                </div>
              </header>

              <div className="byo-section-body">
                <div className="byo-request-head">
                  <h2>{headline}</h2>
                  <p className="small muted">
                    Request expires {formatGrantEndDate(proposal.expiresAt)} · Signed by{" "}
                    {isReporterSigned ? "authorized agent reporter" : "agent operator"} · Vault{" "}
                    <AddressText config={config} address={proposal.vault} />
                  </p>
                </div>

                {reasonView && (
                  <div className="hire-contract-box">
                    <span className="fh-qa-kicker">TYPED REASON FROM AGENT</span>
                    <p className="hire-contract-sentence">
                      {reasonView.isCustomCode ? (
                        <code className="plan-watch-code">{reasonView.text}</code>
                      ) : (
                        reasonView.text
                      )}
                    </p>
                    {reasonView.isCustomCode && reasonView.fields.length > 0 && (
                      <details className="game-fine-print">
                        <summary>Read the fine print · custom reason fields</summary>
                        <div className="game-fine-print-body">
                          <Kv rows={reasonView.fields.map((f) => [f.key, f.formatted])} />
                        </div>
                      </details>
                    )}
                  </div>
                )}

                {stateChanged && (
                  <div className="byo-state-drift-box" role="region" aria-label="Vault state changed warning">
                    <Notice kind="warning">
                      <strong>The vault changed since your agent asked.</strong> Vault balances, spent budget, or settings changed between block{" "}
                      <span className="mono">{proposal.basedOnBlock.toString()}</span> and block{" "}
                      <span className="mono">{blockNumber.toString()}</span>. Check the current numbers below before signing.
                    </Notice>
                    <label className="flow-check byo-confirm-check">
                      <input
                        type="checkbox"
                        checked={confirmedStateDrift}
                        onChange={(e) => setConfirmedStateDrift(e.target.checked)}
                      />
                      <span>
                        <strong>I checked the latest vault state at block {blockNumber.toString()}</strong> and still want to sign this request.
                      </span>
                    </label>
                  </div>
                )}

                {payload.kind === "permit.revoke" ? (
                  <MetricTileGrid columns={2} ariaLabel="Stop request summary">
                    <MetricTile
                      label="WHAT HAPPENS"
                      value="Trading stops immediately"
                      badge={<span className="badge badge-success">Routine</span>}
                      compact
                    >
                      <p className="small muted">
                        Revokes {payload.grantIds.length === 1 ? "this trading permission" : `${payload.grantIds.length} trading permissions`} on-chain.
                      </p>
                    </MetricTile>
                    <MetricTile
                      label="YOUR MONEY"
                      value="Stays in your vault"
                      badge={<span className="badge">Owner only</span>}
                      compact
                    >
                      <p className="small muted">Withdraw any tokens whenever you want from your vault page.</p>
                    </MetricTile>
                  </MetricTileGrid>
                ) : (
                  grantDetails && (
                    <>
                      <MetricTileGrid columns={4} ariaLabel="Requested trading limits">
                        <MetricTile
                          label="TRADE PAIR"
                          value={grantDetails.pairLabel}
                          badge={<span className="badge">Chainlink checked</span>}
                          compact
                        >
                          <p className="small muted">Adapter: {grantDetails.adapterName}</p>
                        </MetricTile>
                        <MetricTile
                          label="MAX PER TRADE"
                          value={grantDetails.maxPerTradeLabel}
                          badge={<span className="badge">{tightened?.maxAmountPerTrade ? "Tightened" : "On-chain cap"}</span>}
                          compact
                        >
                          <p className="small muted">Clamped to vault balance</p>
                        </MetricTile>
                        <MetricTile
                          label="TOTAL BUDGET"
                          value={grantDetails.totalBudgetLabel}
                          badge={<span className="badge">{tightened?.totalBudget ? "Tightened" : "Gross ceiling"}</span>}
                          compact
                        >
                          <p className="small muted">Max spent across swaps</p>
                        </MetricTile>
                        <MetricTile
                          label="RATE AND END"
                          value={grantDetails.rateLabel}
                          badge={<span className="badge">{tightened?.expiry || tightened?.maxExecutionsPerWindow || tightened?.windowSeconds ? "Tightened" : "On-chain"}</span>}
                          compact
                        >
                          <p className="small muted">{grantDetails.endDateLabel}</p>
                        </MetricTile>
                      </MetricTileGrid>

                      <p className="small muted">
                        {grantDetails.howItEnds} {BYO_WORST_CASE_LINE}
                      </p>
                    </>
                  )
                )}

                {(tightenOpen || isDangerous || Boolean(tightened)) && payload.kind !== "permit.revoke" && assets && (
                  <TightenLimitsForm
                    key={`${payload.grant.maxAmountPerTrade}-${payload.grant.totalBudget}-${payload.grant.expiry}`}
                    proposed={payload.grant}
                    inputSymbol={assets.input.symbol}
                    inputDecimals={assets.input.decimals}
                    nowSeconds={nowSeconds}
                    applied={tightened}
                    onApply={onApplyTightening}
                  />
                )}

                {isDangerous && (
                  <>
                    <Notice kind="danger">
                      <strong>Higher risk change.</strong> Tighten limits downward above, or confirm explicitly before signing.
                    </Notice>
                    <label className="field byo-danger-confirm">
                      <span>Type I understand to sign these higher limits</span>
                      <input
                        type="text"
                        className="input"
                        placeholder="I understand"
                        value={dangerInput}
                        onChange={(e) => setDangerInput(e.target.value)}
                      />
                    </label>
                  </>
                )}

                <WalletPreview
                  heading="Before MetaMask opens"
                  whatThisDoes={whatThisDoes}
                  targetAddress={transaction.to}
                  targetLabel="your vault"
                  fundsMovedSummary="None · only your wallet can withdraw"
                  estimatedFeeLabel={estimatedFeeLabel}
                  chainName={config.name}
                  cancelled={txCancelled}
                  finePrintRows={finePrintRows}
                />

                {txState.status === "failed" && !txCancelled && (
                  <Notice kind="danger">{txState.error}</Notice>
                )}

                <div className="actions">
                  <button
                    type="button"
                    className="game-btn game-btn-gold"
                    disabled={!readyToSign}
                    onClick={onSign}
                  >
                    <Icon name="permit" /> Review and sign
                  </button>
                  {canTighten && (
                    <button
                      type="button"
                      className="game-btn game-btn-wood"
                      aria-expanded={showTighten}
                      onClick={() => setTightenOpen((prev) => !prev)}
                    >
                      <Icon name="tools" /> Tighten and sign
                    </button>
                  )}
                  <button
                    type="button"
                    className="game-btn game-btn-parchment"
                    onClick={onDismiss}
                  >
                    Dismiss
                  </button>
                </div>

                <details className="game-fine-print">
                  <summary>Paste a different request link</summary>
                  <div className="game-fine-print-body">{renderPasteForm(true)}</div>
                </details>
              </div>
            </section>
          );
        })()
      )}

      {(loading || review.kind !== "empty") && inboxFeed && (
        <IndexedProposalsList
          config={config}
          feed={inboxFeed}
          vaultOptions={vaultOptions}
          selectedVault={selectedVault}
          onSelectVault={onSelectVault}
          selectedProposalId={selectedProposalId}
          dismissedIds={dismissedIds}
          walletSession={walletSession}
          onOpenProposal={(item) => onOpenIndexedProposal?.(item)}
          onRefresh={onRefreshFeed}
          onLoadMore={onLoadMoreFeed}
          onOpenSignIn={onOpenSignIn}
        />
      )}
    </div>
  );
}

/**
 * Live `/inbox` screen for BYO agent requests:
 * - Lists indexer-backed proposals for the active vault (pending first, then executed, superseded, expired).
 * - Opening any item (or loading a fragment link `/inbox/#<bundle>`) runs the exact U5 fragment-link flow:
 *   browser EIP-712 verification, live on-chain vault state checks, simulation, and local browser dismissals.
 */
export function InboxScreen() {
  const { config, account, canSign, pickChain, selectedVault, selectVault } = useFarm();
  const { list } = useFarmVaults();
  const { summary: pendingSummary } = usePendingRequests();
  const walletSession = useWalletSessionContext();
  const queryClient = useQueryClient();
  const router = useRouter();
  const params = useSearchParams();
  const client = usePublicClient({ chainId: config.id });
  const wagmi = useConfig();
  const { mutate: switchChain } = useSwitchChain();
  const tx = useTx();

  const [fragmentInput, setFragmentInput] = useState(() =>
    typeof window !== "undefined" && window.location.hash.length > 1 ? window.location.hash : "",
  );
  const [selectedIndexed, setSelectedIndexed] = useState<{ id: string; status: ProposalStatus }>();
  const [tighten, setTighten] = useState<GrantTightening | undefined>();
  const [reviewRecord, setReviewRecord] = useState<{ key: string; state: InboxReviewState }>();
  const [feeRecord, setFeeRecord] = useState<{ key: string; label?: string }>();
  const [txCancelled, setTxCancelled] = useState(false);
  const [reloadNonce, setReloadNonce] = useState(0);

  useEffect(() => {
    const onHashChange = () => {
      const raw = window.location.hash;
      if (raw && raw.length > 1) {
        setFragmentInput(raw);
        setSelectedIndexed(undefined);
        setTighten(undefined);
        setTxCancelled(false);
      }
    };
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);

  const extractedFragment = extractFragmentInput(fragmentInput);
  const urlVaultParam = params.get("vault")?.trim();
  const explicitUrlVault =
    urlVaultParam && isAddress(urlVaultParam, { strict: false }) ? (urlVaultParam.toLowerCase() as Address) : undefined;

  const vaultOptions = useMemo(() => {
    const seen = new Set<string>();
    const options: Address[] = [];
    const push = (addr: Address | undefined) => {
      if (!addr) return;
      const lower = addr.toLowerCase() as Address;
      if (!seen.has(lower)) {
        seen.add(lower);
        options.push(lower);
      }
    };
    push(explicitUrlVault);
    for (const item of list) push(item.vault);
    if (selectedVault && list.some((item) => same(item.vault, selectedVault))) push(selectedVault);
    return options;
  }, [explicitUrlVault, list, selectedVault]);

  const activeInboxVault: Address | undefined =
    explicitUrlVault ??
    (selectedVault && list.some((item) => same(item.vault, selectedVault))
      ? (selectedVault.toLowerCase() as Address)
      : undefined) ??
    (list[0]?.vault.toLowerCase() as Address | undefined);

  const proposalsQuery = useVaultProposals(config, activeInboxVault, walletSession.state);

  const inboxFeed: InboxFeedState = useMemo(() => {
    if (!activeInboxVault) return { kind: "no-vault" };
    if (!config.indexerUrl) {
      return { kind: "not-configured", message: "The indexer is not connected on this network." };
    }
    if (proposalsQuery.isLoading) return { kind: "loading" };

    const snap = proposalsQuery.snapshot;
    if (snap?.status === "sign-in-required" || snap?.status === "not-vault-owner") {
      return { kind: "sign-in-required", reason: snap.status, message: snap.message };
    }
    if (snap?.status === "not-configured") {
      return { kind: "not-configured", message: snap.message };
    }
    if (snap?.status === "available") {
      return {
        kind: "ready",
        vault: activeInboxVault,
        items: proposalsQuery.items,
        stale: proposalsQuery.stale,
        staleReason: proposalsQuery.staleError,
        indexedBlock: proposalsQuery.indexedBlock,
        hasMore: proposalsQuery.hasMore,
        loadingMore: proposalsQuery.loadingMore,
        loadMoreError: proposalsQuery.loadMoreError,
      };
    }
    if (snap?.status === "unknown-vault") {
      return {
        kind: "ready",
        vault: activeInboxVault,
        items: [],
        stale: false,
        hasMore: false,
        emptyNote: "The indexer has not found this vault yet. Requests will appear here once indexed.",
      };
    }
    if (snap?.status === "owner-check-unavailable" || snap?.status === "not-available") {
      return { kind: "error", message: snap.message };
    }
    if (proposalsQuery.isError) {
      return { kind: "error", message: errorMessage(proposalsQuery.error) };
    }
    return { kind: "loading" };
  }, [activeInboxVault, config.indexerUrl, proposalsQuery]);

  const otherChainPending = useMemo(() => {
    if (pendingSummary.kind !== "count") return [];
    return pendingSummary.byChain.filter((entry) => entry.chainId !== config.id);
  }, [pendingSummary, config.id]);

  const reviewKey = extractedFragment
    ? JSON.stringify([
        extractedFragment,
        config.id,
        account ?? "",
        canSign,
        explicitUrlVault ?? "",
        reloadNonce,
        tighten
          ? {
              cap: tighten.maxAmountPerTrade?.toString(),
              budget: tighten.totalBudget?.toString(),
              expiry: tighten.expiry?.toString(),
              maxExec: tighten.maxExecutionsPerWindow,
              window: tighten.windowSeconds,
            }
          : null,
      ])
    : "";

  const rawReview: InboxReviewState = !extractedFragment
    ? { kind: "empty" }
    : reviewRecord?.key === reviewKey
      ? reviewRecord.state
      : { kind: "empty" };
  const loading = Boolean(extractedFragment) && reviewRecord?.key !== reviewKey;
  const estimatedFeeLabel = feeRecord?.key === reviewKey ? feeRecord.label : undefined;

  const activeVaultForDismiss =
    rawReview.kind === "ready" || rawReview.kind === "preview-only" || rawReview.kind === "dismissed"
      ? rawReview.verified.proposal.vault
      : activeInboxVault;
  const [dismissedRaw, setDismissedRaw] = useLocalStorage(dismissedStorageKey(config.id, activeVaultForDismiss));
  const dismissedIds = parseDismissedIds(dismissedRaw);

  const review: InboxReviewState = (() => {
    if (rawReview.kind === "ready" || rawReview.kind === "preview-only") {
      const id = proposalDismissId(rawReview.verified.proposal);
      if (dismissedIds.includes(id)) {
        return {
          kind: "dismissed",
          proposalId: id,
          headline: formatProposalHeadline(rawReview.verified.payload, rawReview.assets),
          verified: rawReview.verified,
        };
      }
    }
    return rawReview;
  })();

  useEffect(() => {
    if (!extractedFragment) return;

    const controller = new AbortController();
    let active = true;

    const run = async () => {
      const nowSeconds = BigInt(Math.floor(Date.now() / 1000));
      let verified: VerifiedProposal;
      try {
        verified = await verifyProposalRequest(decodeFragment(extractedFragment), config.id);
      } catch (err) {
        if (!active) return;
        const code: BlockCode = err instanceof ByoError ? err.code : "malformed";
        setReviewRecord({ key: reviewKey, state: { kind: "blocked", code } });
        return;
      }

      try {
        checkLinkTime(verified.proposal, nowSeconds);
      } catch (err) {
        if (!active) return;
        const code: BlockCode = err instanceof ByoError ? err.code : "expired";
        setReviewRecord({ key: reviewKey, state: { kind: "blocked", code, verified } });
        return;
      }

      if (explicitUrlVault && !same(explicitUrlVault, verified.proposal.vault)) {
        if (!active) return;
        setReviewRecord({ key: reviewKey, state: { kind: "blocked", code: "vault-mismatch", verified } });
        return;
      }

      const manifestAssets = resolveAssetsForPayload(config.id, verified.payload);

      if (!account || !canSign || !client) {
        if (!active) return;
        setReviewRecord({
          key: reviewKey,
          state: {
            kind: "preview-only",
            verified,
            reason: !account ? "connect-wallet" : "switch-network",
            notice: !account
              ? `Connect the wallet that owns vault ${shortAddress(verified.proposal.vault)} to check live vault state and sign.`
              : `Switch your wallet to ${config.name} to check live vault state and sign.`,
            assets: manifestAssets,
            nowSeconds,
          },
        });
        return;
      }

      const context: ReviewContext = {
        client,
        chainId: config.id,
        vault: verified.proposal.vault,
        account,
        now: nowSeconds,
        signal: controller.signal,
      };

      const result = await reviewProposalFragment(extractedFragment, context, tighten);
      if (!active || controller.signal.aborted) return;

      if (result.risk === "Blocked") {
        setReviewRecord({ key: reviewKey, state: { kind: "blocked", code: result.code, verified } });
        return;
      }

      if (list.some((item) => same(item.vault, verified.proposal.vault))) {
        selectVault(verified.proposal.vault);
      }

      setReviewRecord({
        key: reviewKey,
        state: {
          kind: "ready",
          verified: result.verified,
          risk: result.risk,
          stateChanged: result.stateChanged,
          blockNumber: result.blockNumber,
          transaction: result.transaction,
          effectiveGrant: result.grant,
          assets: result.assets ?? manifestAssets,
          tightened: tighten,
          nowSeconds,
        },
      });

      const fee = await estimateNetworkFee(client, result.transaction, config.chain.nativeCurrency);
      if (active) setFeeRecord({ key: reviewKey, label: fee?.label });
    };

    void run();

    return () => {
      active = false;
      controller.abort();
    };
  }, [extractedFragment, reviewKey, config, account, canSign, client, tighten, explicitUrlVault, list, selectVault]);

  const handleFragmentSubmit = useCallback(
    (raw: string, indexedMeta?: { id: string; status: ProposalStatus }) => {
      const extracted = extractFragmentInput(raw);
      setFragmentInput(extracted);
      setSelectedIndexed(indexedMeta);
      setTighten(undefined);
      setTxCancelled(false);
      tx.reset();
      if (typeof window !== "undefined" && extracted.startsWith("#")) {
        window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}${extracted}`);
      }
    },
    [tx],
  );

  const handleOpenIndexedProposal = useCallback(
    (item: ProposalsPageProposal) => {
      const fragment = encodeProposalRequestFragment(item.request);
      handleFragmentSubmit(fragment, { id: item.id, status: item.status });
      if (typeof window !== "undefined") {
        window.scrollTo({ top: 0, behavior: "smooth" });
      }
    },
    [handleFragmentSubmit],
  );

  const handleClearLoadedRequest = useCallback(() => {
    setFragmentInput("");
    setSelectedIndexed(undefined);
    setTighten(undefined);
    setTxCancelled(false);
    tx.reset();
    if (typeof window !== "undefined") {
      window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}`);
    }
  }, [tx]);

  const handleSelectVault = useCallback(
    (vault: Address) => {
      selectVault(vault);
      setFragmentInput("");
      setSelectedIndexed(undefined);
      setTighten(undefined);
      setTxCancelled(false);
      tx.reset();
      router.replace(vaultHref("/inbox", vault));
    },
    [selectVault, router, tx],
  );

  useEffect(() => {
    if (txFlowPhase(tx.state) === "confirmed") {
      void queryClient.invalidateQueries({ queryKey: ["owner-gated", "proposals"] });
    }
  }, [tx.state, queryClient]);

  const handleSwitchNetwork = useCallback(
    (chainId: number) => {
      pickChain(chainId);
      switchChain({ chainId: chainId as SupportedChainId });
    },
    [pickChain, switchChain],
  );

  const handleDismiss = useCallback(() => {
    if (review.kind !== "ready" && review.kind !== "preview-only") return;
    const id = proposalDismissId(review.verified.proposal);
    if (!dismissedIds.includes(id)) {
      setDismissedRaw(JSON.stringify([...dismissedIds, id]));
    }
  }, [review, dismissedIds, setDismissedRaw]);

  const handleUndoDismiss = useCallback(() => {
    if (review.kind !== "dismissed") return;
    const remaining = dismissedIds.filter((id) => id !== review.proposalId);
    setDismissedRaw(remaining.length > 0 ? JSON.stringify(remaining) : null);
  }, [review, dismissedIds, setDismissedRaw]);

  const handleSign = useCallback(async () => {
    if (review.kind !== "ready" || !client || !account || !canSign) return;
    const fragment = extractFragmentInput(fragmentInput);
    if (!fragment) return;
    setTxCancelled(false);

    // Re-run lib/byo review right before handing the reviewed transaction to MetaMask.
    const fresh = await reviewProposalFragment(
      fragment,
      { client, chainId: config.id, vault: review.verified.proposal.vault, account },
      review.tightened,
    );
    if (fresh.risk === "Blocked") {
      setReviewRecord({
        key: reviewKey,
        state: { kind: "blocked", code: fresh.code, verified: review.verified },
      });
      return;
    }

    const builtTx = fresh.transaction;
    let rejected = false;
    await tx.run(config.id, async () => {
      const connection = getConnection(wagmi);
      if (connection.chainId !== builtTx.chainId || !connection.address || !same(connection.address, builtTx.account)) {
        throw new Error("The connected wallet or network changed. Review this request again.");
      }
      try {
        return await sendTransaction(wagmi, {
          chainId: builtTx.chainId,
          account: builtTx.account,
          to: builtTx.to,
          data: builtTx.data,
        });
      } catch (err) {
        if (isWalletRejectionError(err)) rejected = true;
        throw err;
      }
    });
    if (rejected) {
      setTxCancelled(true);
      tx.reset();
    }
  }, [review, client, account, canSign, fragmentInput, config.id, reviewKey, wagmi, tx]);

  const queryVaultRaw = params.get("vault");
  const navVault =
    (queryVaultRaw && isAddress(queryVaultRaw) ? (queryVaultRaw as Address) : undefined) ??
    list[0]?.vault;

  return (
    <div className="ff-agents-page">
      <AgentsSubnav active="inbox" vault={navVault} />
      <InboxView
        config={config}
        account={account}
        canSign={canSign}
        fragmentInput={fragmentInput}
        onFragmentSubmit={(raw) => handleFragmentSubmit(raw)}
        loading={loading}
        review={review}
        estimatedFeeLabel={estimatedFeeLabel}
        txState={tx.state}
        txCancelled={txCancelled}
        onApplyTightening={(next) => {
          setTighten(next);
          setTxCancelled(false);
        }}
        onSign={() => void handleSign()}
        onDismiss={handleDismiss}
        onUndoDismiss={handleUndoDismiss}
        onResetTx={() => {
          tx.reset();
          setTxCancelled(false);
        }}
        onRetry={() => setReloadNonce((n) => n + 1)}
        onSwitchNetwork={handleSwitchNetwork}
        inboxFeed={inboxFeed}
        vaultOptions={vaultOptions}
        selectedVault={activeInboxVault}
        onSelectVault={handleSelectVault}
        selectedProposalId={selectedIndexed?.id}
        selectedProposalAdvisoryStatus={selectedIndexed?.status}
        dismissedIds={dismissedIds}
        walletSession={walletSession.state}
        otherChainPending={otherChainPending}
        onOpenIndexedProposal={handleOpenIndexedProposal}
        onClearLoadedRequest={handleClearLoadedRequest}
        onRefreshFeed={() => void proposalsQuery.refresh()}
        onLoadMoreFeed={() => void proposalsQuery.loadMore()}
        onOpenSignIn={walletSession.openModal}
      />
    </div>
  );
}
