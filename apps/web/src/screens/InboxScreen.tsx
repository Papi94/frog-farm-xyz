"use client";

import { useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { isAddress, type Address, type Hex, type PublicClient } from "viem";
import { useConfig, usePublicClient, useSwitchChain } from "wagmi";
import { getConnection, sendTransaction } from "wagmi/actions";
import { art } from "@/art/manifest";
import { AgentsSubnav } from "@/components/AgentsSubnav";
import {
  AdapterRequestCard,
  AgentAdapterGrantPanel,
  adapterTierDisplay,
  BYO_WORST_CASE_LINE,
  ByoBadge,
  INBOX_FRAGMENT_SESSION_KEY,
  IndexedProposalsList,
  TightenLimitsForm,
  checkPreSignProposalDrift,
  clearByoFragment,
  describeBlockCode,
  describePriceBound,
  dismissedStorageKey,
  extractFragmentInput,
  formatByoGrantDetails,
  formatGrantEndDate,
  formatProposalHeadline,
  formatProposalKindLabel,
  isWalletRejectionError,
  parseDismissedIds,
  proposalDismissId,
  readInitialByoFragment,
  renderProposalReasonView,
  resolveAssetsForPayload,
  resolveScopedValue,
  riskStatusKind,
  saveByoFragment,
  adapterHeadline,
  type AdapterInboxReview,
  type ByoAssetSummary,
  type InboxFeedState,
  type ScopedState,
} from "@/components/byo";
import { useFarm, useFarmVaults, vaultHref } from "@/components/FarmContext";
import { ConnectWalletModal } from "@/components/GameModals";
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
import { chainConfigs, getChainConfig, type ChainConfig } from "@/config/chains";
import type { SupportedChainId } from "@/config/wagmi";
import type { WalletSessionState } from "@/lib/auth/session";
import {
  ByoError,
  decodeFragment,
  decodeProposalRequest,
  encodeProposalRequestFragment,
  type GrantFields,
  type ProposalPayload,
} from "@/lib/byo/bundle";
import { readStoredAdapterRequests, storeVerifiedAdapterLink } from "@/lib/byo/adapterEvidenceStore";
import { isAdapterProposalBytes, reviewAdapterProposal, type AdapterReviewResult } from "@/lib/byo/adapterProposal";
import { changedDefaults, reviewedLimits, type AgentAdapterContext, type AgentAdapterGrantReview } from "@/lib/byo/agentAdapterGrant";
import { reviewProposalFragment, type GrantTightening, type ReviewContext } from "@/lib/byo/proposal";
import { parseIndexedAdapters } from "@/lib/enabledAdapters";
import { useIndexerView } from "@/lib/indexer/client";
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
import type { PriceBound } from "@/lib/priceCheck";
import { same } from "@/lib/reports/envelopes";
import type { TxState } from "@/lib/tx";

export type InboxReviewState =
  | { kind: "empty" }
  | { kind: "dismissed"; proposalId: string; headline: string; verified: { proposal: { vault: Address } } }
  | { kind: "blocked"; code: BlockCode; verified?: { chainId: number }; targetChainId?: number }
  | AdapterInboxReview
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
      priceBound?: PriceBound;
      stateChanged: boolean;
      blockNumber: bigint;
      transaction: { chainId: number; account: Address; to: Address; data: Hex; value: 0n };
      effectiveGrant?: GrantFields;
      assets?: ByoAssetSummary;
      tightened?: GrantTightening;
      estimatedFeeLabel?: string;
      nowSeconds: bigint;
      /** Bumped whenever a pre-sign re-review detects drift so confirmations reset. */
      recheckRevision?: number;
      recheckNotice?: string;
      /** Set when the permission names an adapter the agent built and every gate passed. */
      agentAdapter?: AgentAdapterGrantReview;
      /** For an agent-built adapter: the exact reviewed limits the pre-sign re-check rebuilds the grant from. */
      signLimits?: GrantTightening;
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
  /** Opens inline wallet connection without leaving the inbox page or dropping the #fragment. */
  onConnectWallet?: () => void;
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
  onConnectWallet,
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
  const [tightenOpenRecord, setTightenOpenRecord] = useState<ScopedState<boolean | null>>({ key: "", value: null });
  const [driftRecord, setDriftRecord] = useState<ScopedState<boolean>>({ key: "", value: false });
  const [dangerRecord, setDangerRecord] = useState<ScopedState<string>>({ key: "", value: "" });

  const proposalDigest = review.kind === "ready" ? review.verified.digest : "";
  const confirmKey =
    review.kind === "ready" ? `${review.verified.digest}:${review.recheckRevision ?? 0}` : "";
  const driftKey =
    review.kind === "ready"
      ? `${review.verified.digest}:${review.blockNumber.toString()}:${review.stateChanged ? "1" : "0"}:${review.recheckRevision ?? 0}`
      : "";
  const dangerKey =
    review.kind === "ready"
      ? `${review.verified.digest}:${review.risk}:${review.recheckRevision ?? 0}`
      : "";

  const tightenOpen = resolveScopedValue(tightenOpenRecord, proposalDigest, null);
  const confirmedStateDrift = resolveScopedValue(driftRecord, driftKey, false);
  const dangerInput = resolveScopedValue(dangerRecord, dangerKey, "");

  const phase = txFlowPhase(txState);
  const txHash = txHashOf(txState);

  const handlePasteSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    setDriftRecord({ key: "", value: false });
    setDangerRecord({ key: "", value: "" });
    setTightenOpenRecord({ key: "", value: null });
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
              connected={Boolean(account)}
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
          const targetChainId = review.targetChainId ?? review.verified?.chainId;
          const targetChain = targetChainId !== undefined ? getChainConfig(targetChainId) : undefined;
          const info = describeBlockCode(review.code, { targetChainName: targetChain?.name });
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
                  <Link className="text-link small" href="/agents">
                    ← Back to Agents
                  </Link>
                </div>
              </div>
            </section>
          );
        })()
      ) : review.kind === "adapter" ? (
        <AdapterRequestCard
          config={config}
          review={review}
          account={account}
          txState={txState}
          txCancelled={txCancelled}
          onSign={onSign}
          onDismiss={onDismiss}
          onConnectWallet={onConnectWallet}
          onSwitchNetwork={onSwitchNetwork}
          onRetry={onRetry}
          onResetTx={onResetTx}
          footer={
            <details className="game-fine-print">
              <summary>Paste a different request link</summary>
              <div className="game-fine-print-body">{renderPasteForm(true)}</div>
            </details>
          }
        />
      ) : review.kind === "preview-only" ? (
        (() => {
          const { verified, assets, nowSeconds } = review;
          const headline = formatProposalHeadline(verified.payload, assets);
          const reasonView = renderProposalReasonView(verified.payload.reason);
          const targetChain = getChainConfig(verified.chainId);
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
                    <button
                      type="button"
                      className="game-btn game-btn-gold"
                      onClick={() => onConnectWallet?.()}
                    >
                      <Icon name="wallet" /> Connect owner wallet
                    </button>
                  ) : (
                    targetChain &&
                    onSwitchNetwork && (
                      <button
                        type="button"
                        className="game-btn game-btn-gold"
                        onClick={() => onSwitchNetwork(targetChain.id)}
                      >
                        Use {targetChain.name}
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
            priceBound,
            stateChanged,
            blockNumber,
            transaction,
            effectiveGrant,
            assets,
            tightened,
            nowSeconds,
            recheckNotice,
          } = review;

          const { proposal, payload } = verified;
          const isRevoke = payload.kind === "permit.revoke";
          const priceBoundInfo = describePriceBound(priceBound, config.testnet);
          const isUnboundedPrice = !isRevoke && priceBound === "unbounded";
          const priceBoundBlocked = !isRevoke && (priceBound === undefined || (isUnboundedPrice && !config.testnet));
          const canTighten = !isRevoke && Boolean(effectiveGrant && assets);
          const effectivePayload: ProposalPayload =
            !isRevoke && effectiveGrant ? { ...payload, grant: effectiveGrant } : payload;
          const headline = formatProposalHeadline(effectivePayload, assets);
          const reasonView = renderProposalReasonView(payload.reason);
          const isReporterSigned = !same(proposal.proposer, proposal.operator);
          const isDangerous = risk === "Dangerous";
          const dangerConfirmed = !isDangerous || dangerInput.trim().toLowerCase() === "i understand";
          const driftConfirmed = !stateChanged || confirmedStateDrift;
          const readyToSign = canSign && !priceBoundBlocked && driftConfirmed && dangerConfirmed && phase === "editing";
          const signDisabledReason = priceBoundBlocked
            ? priceBound === undefined
              ? "Price bound could not be verified. Reopen this link before signing."
              : "Blocked on mainnet: turn the Chainlink price check on or use a guarded adapter."
            : !canSign
              ? "Connect the vault owner wallet to sign."
              : stateChanged && !confirmedStateDrift
                ? "Tick the updated vault state box above first."
                : isDangerous && !dangerConfirmed
                  ? review.agentAdapter
                    ? "Type I understand above to use this adapter."
                    : "Type I understand above to approve higher limits."
                  : undefined;
          const primaryCtaLabel =
            payload.kind === "permit.revoke"
              ? "Stop agent in your wallet"
              : payload.kind === "permit.change"
                ? "Update limits in your wallet"
                : "Approve limits in your wallet";
          const showTighten = canTighten && (tightenOpen ?? (defaultTightenOpen || isDangerous || Boolean(tightened)));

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
            ...(payload.kind !== "permit.revoke"
              ? ([["Price bound", priceBoundInfo.finePrint]] as [string, string][])
              : []),
            ...(review.agentAdapter
              ? review.agentAdapter.routes.map((route, index) => [`Route ${index + 1} bytes`, route.bytes] as [string, string])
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
                      : `${headline}. Only you can withdraw.`}
                  </p>
                }
                primary={{ label: "Back to your vault", href: vaultHref("/vault", proposal.vault) }}
                secondary={
                  payload.kind === "permit.revoke"
                    ? { label: "Withdraw", href: vaultHref("/withdraw", proposal.vault) }
                    : { label: "View activity", href: vaultHref("/activity", proposal.vault) }
                }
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
              key={confirmKey}
              className="barn-hero-card"
              data-byo-state="ready"
              data-byo-risk={risk}
              data-state-changed={stateChanged ? "true" : "false"}
              data-byo-confirm-key={confirmKey}
            >
              <header className="barn-hero-rail">
                <ByoBadge showArt compact />
                <div className="actions">
                  <span className="badge">{formatProposalKindLabel(payload.kind)}</span>
                  {stateChanged && <Status label="Vault changed" kind="warning" />}
                  {review.agentAdapter && (
                    <Status
                      label={adapterTierDisplay(review.agentAdapter.report.tier).label}
                      kind={adapterTierDisplay(review.agentAdapter.report.tier).kind}
                    />
                  )}
                  <Status label={risk} kind={riskStatusKind(risk)} />
                </div>
              </header>

              <div className="byo-section-body">
                {recheckNotice && <Notice kind="warning">{recheckNotice}</Notice>}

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
                    <span className="fh-qa-kicker">WHY YOUR AGENT ASKED</span>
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
                        onChange={(e) => setDriftRecord({ key: driftKey, value: e.target.checked })}
                      />
                      <span>
                        <strong>I checked my current vault balances and limits</strong> and still want to sign this request.
                      </span>
                    </label>
                  </div>
                )}

                {review.agentAdapter && effectiveGrant && assets && (
                  <AgentAdapterGrantPanel
                    config={config}
                    review={review.agentAdapter}
                    grant={effectiveGrant}
                    inputDecimals={assets.input.decimals}
                  />
                )}

                {!isRevoke && priceBoundInfo.warningText && (
                  <Notice kind={priceBoundInfo.kind === "danger" ? "danger" : "warning"}>
                    <strong>{priceBoundInfo.label}.</strong> {priceBoundInfo.warningText}
                  </Notice>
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
                      <div className="byo-row-head">
                        <span className="fh-qa-kicker">REQUESTED LIMITS</span>
                        {canTighten && (
                          <button
                            type="button"
                            className="game-btn game-btn-parchment game-btn-sm"
                            aria-expanded={showTighten}
                            onClick={() => setTightenOpenRecord({ key: proposalDigest, value: !showTighten })}
                          >
                            <Icon name="tools" /> {showTighten ? "Hide limit editor" : "Tighten limits"}
                          </button>
                        )}
                      </div>

                      <MetricTileGrid columns={4} ariaLabel="Requested trading limits">
                        <MetricTile
                          label="TRADE PAIR"
                          value={grantDetails.pairLabel}
                          badge={
                            priceBoundInfo.kind === "neutral" ? (
                              <span className="badge">{priceBoundInfo.label}</span>
                            ) : (
                              <Status label={priceBoundInfo.label} kind={priceBoundInfo.kind} />
                            )
                          }
                          compact
                        >
                          <p className="small muted">{priceBoundInfo.tileNote}</p>
                        </MetricTile>
                        <MetricTile
                          label="MAX PER TRADE"
                          value={grantDetails.maxPerTradeLabel}
                          badge={<span className="badge">{tightened?.maxAmountPerTrade ? "Tightened" : "On-chain cap"}</span>}
                          compact
                        >
                          <p className="small muted">Limited by cash in your vault</p>
                        </MetricTile>
                        <MetricTile
                          label="TOTAL BUDGET"
                          value={grantDetails.totalBudgetLabel}
                          badge={<span className="badge">{tightened?.totalBudget ? "Tightened" : "Max total"}</span>}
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

                {showTighten && assets && (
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

                {isDangerous && !priceBoundBlocked && (
                  <>
                    <Notice kind="danger">
                      <strong>
                        {isUnboundedPrice
                          ? "No on-chain price bound on this request."
                          : review.agentAdapter
                            ? "Adapter not reviewed by Frog Farm."
                            : "Higher risk change."}
                      </strong>{" "}
                      {isUnboundedPrice
                        ? "Tightening limits above does not add a price floor. Turn the Chainlink price check on or use a guarded adapter, or confirm explicitly before signing on testnet."
                        : review.agentAdapter
                          ? "Your agent built this adapter. Keep the limits low, and confirm explicitly before signing."
                          : "Tighten limits downward above, or confirm explicitly before signing."}
                    </Notice>
                    <label className="field byo-danger-confirm">
                      <span>
                        {isUnboundedPrice
                          ? "Type I understand to sign without an on-chain price bound on testnet"
                          : review.agentAdapter
                            ? "Type I understand to let your agent trade through this adapter"
                            : "Type I understand to sign these higher limits"}
                      </span>
                      <input
                        type="text"
                        className="input"
                        placeholder="I understand"
                        value={dangerInput}
                        onChange={(e) => setDangerRecord({ key: dangerKey, value: e.target.value })}
                      />
                    </label>
                  </>
                )}

                <WalletPreview
                  heading="Before your wallet opens"
                  whatThisDoes={whatThisDoes}
                  targetAddress={transaction.to}
                  targetLabel="your vault"
                  fundsMovedSummary="None · only you can withdraw"
                  estimatedFeeLabel={review.estimatedFeeLabel ?? estimatedFeeLabel}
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
                    <Icon name="permit" /> {primaryCtaLabel}
                  </button>
                  <button
                    type="button"
                    className="game-btn game-btn-parchment"
                    onClick={onDismiss}
                  >
                    Dismiss
                  </button>
                </div>
                {signDisabledReason && (
                  <small className="barn-disabled-reason">{signDisabledReason}</small>
                )}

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
          connected={Boolean(account)}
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
const ADAPTERS_PARAMS = new URLSearchParams();


/** Turns an adapter review into the inbox state, with a fee estimate when the owner can sign. */
async function adapterReviewState(
  result: AdapterReviewResult,
  client: PublicClient,
  account: Address | undefined,
  canSign: boolean,
  config: ChainConfig,
  previous?: AdapterInboxReview,
  recheckNotice?: string,
): Promise<InboxReviewState> {
  if (result.status === "blocked") {
    return { kind: "blocked", code: result.code, verified: result.verified };
  }
  const tx = result.transaction;
  const fee = tx
    ? await estimateNetworkFee(client, { account: tx.account, to: tx.to, data: tx.data }, config.chain.nativeCurrency)
    : undefined;
  return {
    kind: "adapter",
    result,
    mode: !account ? "connect-wallet" : !canSign ? "switch-network" : "ready",
    estimatedFeeLabel: fee?.label,
    recheckRevision: previous ? (previous.recheckRevision ?? 0) + (recheckNotice ? 1 : 0) : undefined,
    recheckNotice,
  };
}

export function InboxScreen() {
  const { config, account, canSign, pickChain, selectedVault, selectVault } = useFarm();
  const { list } = useFarmVaults();
  const { summary: pendingSummary } = usePendingRequests();
  const walletSession = useWalletSessionContext();
  const queryClient = useQueryClient();
  const router = useRouter();
  const listRef = useRef(list);
  useEffect(() => {
    listRef.current = list;
  }, [list]);
  const params = useSearchParams();
  const client = usePublicClient({ chainId: config.id });
  const wagmi = useConfig();
  const { mutate: switchChain } = useSwitchChain();
  const tx = useTx();
  const { reset: resetTx } = tx;

  const [fragmentInput, setFragmentInput] = useState(() =>
    typeof window !== "undefined"
      ? readInitialByoFragment(INBOX_FRAGMENT_SESSION_KEY, window.location.hash, window.sessionStorage)
      : "",
  );
  const [selectedIndexed, setSelectedIndexed] = useState<{ id: string; status: ProposalStatus }>();
  const [connectOpen, setConnectOpen] = useState(false);
  const [tighten, setTighten] = useState<GrantTightening | undefined>();
  const [reviewRecord, setReviewRecord] = useState<{ key: string; state: InboxReviewState }>();
  const [txCancelled, setTxCancelled] = useState(false);
  const [reloadNonce, setReloadNonce] = useState(0);

  useEffect(() => {
    const onHashChange = () => {
      const raw = window.location.hash;
      const next = raw && raw.length > 1 ? raw : "";
      if (next) {
        saveByoFragment(INBOX_FRAGMENT_SESSION_KEY, next, window.sessionStorage);
      } else {
        clearByoFragment(INBOX_FRAGMENT_SESSION_KEY, window.sessionStorage);
      }
      setFragmentInput(next);
      setSelectedIndexed(undefined);
      setTighten(undefined);
      setTxCancelled(false);
      resetTx();
    };
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, [resetTx]);

  const extractedFragment = extractFragmentInput(fragmentInput);

  useEffect(() => {
    if (typeof window === "undefined") return;
    if (tx.state.status === "confirmed") {
      clearByoFragment(INBOX_FRAGMENT_SESSION_KEY, window.sessionStorage);
      return;
    }
    if (extractedFragment.startsWith("#") && extractedFragment.length > 1) {
      saveByoFragment(INBOX_FRAGMENT_SESSION_KEY, extractedFragment, window.sessionStorage);
      if (window.location.hash !== extractedFragment) {
        window.history.replaceState(null, "", extractedFragment);
      }
    }
  }, [extractedFragment, tx.state.status]);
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
  const indexedAdapters = useIndexerView(config, activeInboxVault, "adapters", ADAPTERS_PARAMS, parseIndexedAdapters, () => 30_000);

  // Evidence for permissions that name an adapter the agent built: its signed adapter.enable requests from the feed and
  // the indexer's codehash watch. The review re-verifies every request and re-checks the adapter itself.
  const agentAdapterRequests = useMemo(
    () => proposalsQuery.items.filter((item) => item.kind === "adapter.enable"),
    [proposalsQuery.items],
  );
  const agentAdapterKey = [
    ...agentAdapterRequests.map((item) => item.id),
    ...(indexedAdapters.data ?? []).map((item) => `${item.adapter}:${item.codehash ?? ""}:${item.status ?? ""}`),
  ].join(",");
  // Evidence for one vault: the feed's requests plus any adapter request link the owner already opened here.
  const agentAdaptersFor = useCallback(
    (context: AgentAdapterContext, vault: Address): AgentAdapterContext => ({
      ...context,
      requests: [
        ...context.requests,
        ...readStoredAdapterRequests(typeof window === "undefined" ? undefined : window.localStorage, {
          chainId: config.id, vault, nowSeconds: BigInt(Math.floor(Date.now() / 1000)),
        }),
      ],
    }),
    [config.id],
  );
  const agentAdapters = useMemo<AgentAdapterContext>(
    () => ({ requests: agentAdapterRequests.map((item) => item.request), indexed: indexedAdapters.data }),
    // The key captures every field the review reads.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [agentAdapterKey],
  );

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
        agentAdapterKey,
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
  const estimatedFeeLabel = rawReview.kind === "ready" ? rawReview.estimatedFeeLabel : undefined;

  const activeVaultForDismiss =
    rawReview.kind === "ready" || rawReview.kind === "preview-only" || rawReview.kind === "dismissed"
      ? rawReview.verified.proposal.vault
      : rawReview.kind === "adapter"
        ? rawReview.result.verified.proposal.vault
        : activeInboxVault;
  const [dismissedRaw, setDismissedRaw] = useLocalStorage(dismissedStorageKey(config.id, activeVaultForDismiss));
  const dismissedIds = parseDismissedIds(dismissedRaw);

  const review: InboxReviewState = (() => {
    if (rawReview.kind === "adapter") {
      const { verified } = rawReview.result;
      const id = proposalDismissId(verified.proposal);
      if (dismissedIds.includes(id)) {
        return { kind: "dismissed", proposalId: id, headline: adapterHeadline(verified.payload.purpose), verified };
      }
    }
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
      let bytes: Uint8Array | undefined;
      let verified: VerifiedProposal;
      try {
        bytes = decodeFragment(extractedFragment);
        if (isAdapterProposalBytes(bytes)) {
          if (!client) {
            setReviewRecord({ key: reviewKey, state: { kind: "blocked", code: "state-unavailable" } });
            return;
          }
          const result = await reviewAdapterProposal(bytes, {
            client,
            chainId: config.id,
            vault: explicitUrlVault ?? (decodeProposalRequest(bytes).proposal.vault.toLowerCase() as Address),
            account: account && canSign ? account : undefined,
            now: nowSeconds,
            signal: controller.signal,
          });
          if (!active || controller.signal.aborted) return;
          // Keep the request the browser just verified, so a later permission request for this adapter has its signed
          // routes and codehash even where no indexer feed carries it. It is re-verified again before it counts.
          if (result.status === "review" && typeof window !== "undefined") {
            storeVerifiedAdapterLink(window.localStorage, {
              chainId: config.id, vault: result.verified.proposal.vault, nowSeconds: BigInt(Math.floor(Date.now() / 1000)),
            }, bytes);
          }
          setReviewRecord({ key: reviewKey, state: await adapterReviewState(result, client, account, canSign, config) });
          return;
        }
        verified = await verifyProposalRequest(bytes, config.id);
      } catch (err) {
        if (!active) return;
        const code: BlockCode = err instanceof ByoError ? err.code : "malformed";
        let targetChainId: number | undefined;
        if (code === "chain-mismatch" && bytes) {
          for (const candidate of chainConfigs) {
            if (candidate.id === config.id) continue;
            try {
              await verifyProposalRequest(bytes, candidate.id);
              targetChainId = candidate.id;
              break;
            } catch {
              // Keep checking supported chains via lib/byo without parsing bundle bytes manually.
            }
          }
        }
        if (!active) return;
        setReviewRecord({ key: reviewKey, state: { kind: "blocked", code, targetChainId } });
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
        const targetChainName = getChainConfig(verified.chainId)?.name ?? "the link's network";
        setReviewRecord({
          key: reviewKey,
          state: {
            kind: "preview-only",
            verified,
            reason: !account ? "connect-wallet" : "switch-network",
            notice: !account
              ? `Connect the wallet that owns vault ${shortAddress(verified.proposal.vault)} to check live vault state and sign.`
              : `Use ${targetChainName} in your wallet to check live vault state and sign.`,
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
        agentAdapters: agentAdaptersFor(agentAdapters, verified.proposal.vault),
      };

      const result = await reviewProposalFragment(extractedFragment, context, tighten);
      if (!active || controller.signal.aborted) return;

      if (result.risk === "Blocked") {
        setReviewRecord({ key: reviewKey, state: { kind: "blocked", code: result.code, verified } });
        return;
      }
      if (result.verified.payload.kind !== "permit.revoke" && !result.priceBound) {
        setReviewRecord({ key: reviewKey, state: { kind: "blocked", code: "state-unavailable", verified } });
        return;
      }

      if (listRef.current.some((item) => same(item.vault, verified.proposal.vault))) {
        selectVault(verified.proposal.vault);
      }

      const fee = await estimateNetworkFee(
        client,
        { account: result.transaction.account, to: result.transaction.to, data: result.transaction.data },
        config.chain.nativeCurrency,
      );
      if (!active || controller.signal.aborted) return;

      setReviewRecord({
        key: reviewKey,
        state: {
          kind: "ready",
          verified: result.verified,
          risk: result.risk,
          priceBound: result.priceBound,
          stateChanged: result.stateChanged,
          blockNumber: result.blockNumber,
          transaction: result.transaction,
          effectiveGrant: result.grant,
          assets: result.assets ?? manifestAssets,
          tightened: tighten ?? (result.agentAdapter && result.verified.payload.kind !== "permit.revoke"
            ? changedDefaults(result.agentAdapter.defaults, result.verified.payload.grant)
            : undefined),
          // An agent-built adapter's pre-sign re-check uses the exact limits reviewed here, never defaults or the request.
          signLimits: result.agentAdapter && result.grant ? reviewedLimits(result.grant) : undefined,
          estimatedFeeLabel: fee?.label,
          nowSeconds,
          agentAdapter: result.agentAdapter,
        },
      });
    };

    void run();

    return () => {
      active = false;
      controller.abort();
    };
  }, [extractedFragment, reviewKey, config, account, canSign, client, tighten, explicitUrlVault, selectVault, agentAdapters, agentAdaptersFor]);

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
    if (review.kind !== "ready" && review.kind !== "preview-only" && review.kind !== "adapter") return;
    const id = proposalDismissId(review.kind === "adapter" ? review.result.verified.proposal : review.verified.proposal);
    if (!dismissedIds.includes(id)) {
      setDismissedRaw(JSON.stringify([...dismissedIds, id]));
    }
  }, [review, dismissedIds, setDismissedRaw]);

  const handleUndoDismiss = useCallback(() => {
    if (review.kind !== "dismissed") return;
    const remaining = dismissedIds.filter((id) => id !== review.proposalId);
    setDismissedRaw(remaining.length > 0 ? JSON.stringify(remaining) : null);
  }, [review, dismissedIds, setDismissedRaw]);

  const signAdapter = useCallback(async (current: AdapterInboxReview) => {
    if (!client || !account || !canSign || !current.result.transaction) return;
    const fragment = extractFragmentInput(fragmentInput);
    if (!fragment) return;
    setTxCancelled(false);
    // Re-run every check and the simulation right before the wallet opens. Anything that moved resets the card.
    const fresh = await reviewAdapterProposal(decodeFragment(fragment), {
      client, chainId: config.id, vault: current.result.verified.proposal.vault, account,
    });
    const before = current.result;
    const unchanged = fresh.status === "review" && fresh.transaction !== undefined && before.transaction !== undefined &&
      fresh.verified.digest === before.verified.digest && fresh.report.tier === before.report.tier &&
      fresh.report.liveCodehash === before.report.liveCodehash && fresh.transaction.data === before.transaction.data &&
      same(fresh.transaction.to, before.transaction.to) && same(fresh.transaction.account, before.transaction.account);
    if (!unchanged) {
      setReviewRecord({
        key: reviewKey,
        state: await adapterReviewState(fresh, client, account, canSign, config, current,
          "Something changed since you opened this request. Check it again before signing."),
      });
      return;
    }
    const builtTx = fresh.transaction!;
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
  }, [client, account, canSign, fragmentInput, config, reviewKey, wagmi, tx]);

  const handleSign = useCallback(async () => {
    if (review.kind === "adapter") {
      await signAdapter(review);
      return;
    }
    if (review.kind !== "ready" || !client || !account || !canSign) return;
    if (
      review.verified.payload.kind !== "permit.revoke" &&
      (review.priceBound === undefined || (review.priceBound === "unbounded" && !config.testnet))
    ) {
      return;
    }
    const fragment = extractFragmentInput(fragmentInput);
    if (!fragment) return;
    setTxCancelled(false);

    // Re-run full lib/byo review right before handing the reviewed transaction to MetaMask.
    const fresh = await reviewProposalFragment(
      fragment,
      {
        client, chainId: config.id, vault: review.verified.proposal.vault, account,
        agentAdapters: agentAdaptersFor(agentAdapters, review.verified.proposal.vault),
      },
      review.signLimits ?? review.tightened,
    );
    const drift = checkPreSignProposalDrift(
      {
        digest: review.verified.digest,
        stateChanged: review.stateChanged,
        risk: review.risk,
        effectiveGrant: review.effectiveGrant,
        transaction: review.transaction,
      },
      fresh,
    );

    if (drift.outcome === "blocked") {
      setReviewRecord({
        key: reviewKey,
        state: { kind: "blocked", code: drift.code, verified: review.verified },
      });
      return;
    }

    if (drift.outcome === "changed") {
      const refreshedFee = await estimateNetworkFee(
        client,
        {
          account: drift.fresh.transaction.account,
          to: drift.fresh.transaction.to,
          data: drift.fresh.transaction.data,
        },
        config.chain.nativeCurrency,
      );
      setReviewRecord({
        key: reviewKey,
        state: {
          ...review,
          verified: drift.fresh.verified,
          risk: drift.fresh.risk,
          priceBound: drift.fresh.priceBound,
          stateChanged: drift.fresh.stateChanged,
          blockNumber: drift.fresh.blockNumber,
          transaction: drift.fresh.transaction,
          effectiveGrant: drift.fresh.grant,
          assets: drift.fresh.assets ?? review.assets,
          agentAdapter: drift.fresh.agentAdapter,
          signLimits: drift.fresh.agentAdapter && drift.fresh.grant ? reviewedLimits(drift.fresh.grant) : undefined,
          estimatedFeeLabel: refreshedFee?.label ?? review.estimatedFeeLabel,
          nowSeconds: BigInt(Math.floor(Date.now() / 1000)),
          recheckRevision: (review.recheckRevision ?? 0) + 1,
          recheckNotice: drift.notice,
        },
      });
      return;
    }

    const builtTx = drift.transaction;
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
  }, [review, client, account, canSign, fragmentInput, config.id, config.testnet, config.chain.nativeCurrency, reviewKey, wagmi, tx, signAdapter, agentAdapters, agentAdaptersFor]);

  const queryVaultRaw = params.get("vault");
  const navVault =
    (queryVaultRaw && isAddress(queryVaultRaw) ? (queryVaultRaw as Address) : undefined) ??
    list[0]?.vault;

  return (
    <div className="ff-agents-page">
      <AgentsSubnav active="inbox" vault={navVault} chainId={config.id} chainName={config.name} />
      <InboxView
        key={extractedFragment}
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
        onConnectWallet={() => setConnectOpen(true)}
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
      {connectOpen && <ConnectWalletModal onClose={() => setConnectOpen(false)} />}
    </div>
  );
}
