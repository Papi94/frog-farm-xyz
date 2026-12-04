"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { isAddress, type Address, type Hex } from "viem";
import { useConfig, usePublicClient, useSwitchChain } from "wagmi";
import { getConnection, sendTransaction } from "wagmi/actions";
import { art } from "@/art/manifest";
import {
  BYO_WORST_CASE_LINE,
  ByoBadge,
  TightenLimitsForm,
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
  renderProposalReasonView,
  riskStatusKind,
  type ByoAssetSummary,
} from "@/components/byo";
import { useFarm, useFarmVaults, vaultHref } from "@/components/FarmContext";
import { Icon } from "@/components/icons";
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
import type { ChainConfig } from "@/config/chains";
import type { SupportedChainId } from "@/config/wagmi";
import { ByoError, decodeFragment, type GrantFields, type ProposalPayload } from "@/lib/byo/bundle";
import { reviewProposalFragment, type GrantTightening, type ReviewContext } from "@/lib/byo/proposal";
import { pinnedDeployment, type BlockCode, type Risk } from "@/lib/byo/risk";
import { checkLinkTime, verifyProposalRequest, type VerifiedProposal } from "@/lib/byo/verify";
import { shortAddress } from "@/lib/format";
import { useLocalStorage, useTx } from "@/lib/hooks";
import { txFlowPhase, txHashOf } from "@/lib/journey";
import { estimateNetworkFee } from "@/lib/networkFee";
import type { PriceBound } from "@/lib/priceCheck";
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
      priceBound?: PriceBound;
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
}

function resolveAssetsForPayload(chainId: number, payload: ProposalPayload): ByoAssetSummary | undefined {
  if (payload.kind === "permit.revoke") return undefined;
  const deployment = pinnedDeployment(chainId);
  if (!deployment) return undefined;
  const entries = Object.entries(deployment.tokens);
  const input = entries.find(([, token]) => same(token.address, payload.grant.tokenIn));
  const output = entries.find(([, token]) => same(token.address, payload.grant.tokenOut));
  const adapter = deployment.adapters.find((item) => same(item.address, payload.grant.adapter));
  if (!input || !output || !adapter) return undefined;
  return {
    input: { symbol: input[0], decimals: input[1].decimals },
    output: { symbol: output[0], decimals: output[1].decimals },
    adapter: { name: adapter.name, address: adapter.address },
  };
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

  const renderPasteForm = (compact = false) => (
    <form className={`byo-paste-form${compact ? " byo-paste-form--compact" : ""}`} onSubmit={handlePasteSubmit}>
      <label className="field">
        <span>{compact ? "Paste another agent request link" : "Agent request link"}</span>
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

      {loading ? (
        <section className="barn-hero-card">
          <div className="byo-section-body">
            <FieldLoading label="Verifying request signature and checking latest vault state" />
          </div>
        </section>
      ) : review.kind === "empty" ? (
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
            priceBound,
            stateChanged,
            blockNumber,
            transaction,
            effectiveGrant,
            assets,
            tightened,
            nowSeconds,
          } = review;

          const { proposal, payload } = verified;
          const priceBoundInfo = describePriceBound(priceBound);
          const isUnboundedPrice = priceBound === "unbounded";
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
            ...(payload.kind !== "permit.revoke"
              ? ([["Price bound", priceBoundInfo.finePrint]] as [string, string][])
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

                {isUnboundedPrice && priceBoundInfo.warningText && (
                  <Notice kind="warning">
                    <strong>No on-chain price bound.</strong> {priceBoundInfo.warningText}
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
    </div>
  );
}

/**
 * Live `/inbox` screen for BYO fragment requests (`/inbox/#<bundle>`).
 * Verifies signatures, authorization, and stateHash strictly via lib/byo and stores local browser dismissals with zero off-chain signatures.
 */
export function InboxScreen() {
  const { config, account, canSign, pickChain, selectVault } = useFarm();
  const { list } = useFarmVaults();
  const params = useSearchParams();
  const client = usePublicClient({ chainId: config.id });
  const wagmi = useConfig();
  const { mutate: switchChain } = useSwitchChain();
  const tx = useTx();

  const [fragmentInput, setFragmentInput] = useState(() =>
    typeof window !== "undefined" && window.location.hash.length > 1 ? window.location.hash : "",
  );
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
      : explicitUrlVault;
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
          priceBound: result.priceBound,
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
    (raw: string) => {
      const extracted = extractFragmentInput(raw);
      setFragmentInput(extracted);
      setTighten(undefined);
      setTxCancelled(false);
      tx.reset();
      if (typeof window !== "undefined" && extracted.startsWith("#")) {
        window.history.replaceState(null, "", extracted);
      }
    },
    [tx],
  );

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

  return (
    <InboxView
      config={config}
      account={account}
      canSign={canSign}
      fragmentInput={fragmentInput}
      onFragmentSubmit={handleFragmentSubmit}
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
    />
  );
}
