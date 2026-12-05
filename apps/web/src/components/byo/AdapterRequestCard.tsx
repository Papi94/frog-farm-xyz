"use client";

import { useState, type ReactNode } from "react";
import type { Address } from "viem";
import { art } from "@/art/manifest";
import { vaultHref } from "@/components/FarmContext";
import { Icon } from "@/components/icons";
import { FlowDoneScene, FlowInFlightCard, FlowRevertedCard, FlowUnconfirmedCard } from "@/components/SignedFlowState";
import {
  AddressText,
  Kv,
  MetricTile,
  MetricTileGrid,
  Notice,
  Status,
  TokenPair,
  WalletPreview,
} from "@/components/ui";
import type { ChainConfig } from "@/config/chains";
import type { AdapterCheck } from "@/lib/adapterChecks";
import type { AdapterReviewReady } from "@/lib/byo/adapterProposal";
import { shortAddress } from "@/lib/format";
import { txFlowPhase, txHashOf } from "@/lib/journey";
import { same } from "@/lib/reports/envelopes";
import type { TxState } from "@/lib/tx";
import { encodeSetAdapter } from "@/lib/vaultCalls";
import { ByoBadge } from "./ByoBadge";
import {
  ADAPTER_KIND_LABEL,
  adapterConfirmMatches,
  adapterConfirmPhrase,
  adapterHeadline,
  adapterRiskLine,
  adapterTierDisplay,
  adapterTierNotice,
  checkStatusDisplay,
  uncheckedPairs,
} from "./adapterView";
import { formatGrantEndDate } from "./byoView";

/** Inbox review state for an adapter.enable request. */
export interface AdapterInboxReview {
  kind: "adapter";
  result: AdapterReviewReady;
  /** ready: owner wallet on this network. Otherwise the checks ran but nothing can be signed yet. */
  mode: "ready" | "connect-wallet" | "switch-network";
  estimatedFeeLabel?: string;
  recheckRevision?: number;
  recheckNotice?: string;
}

export interface AdapterRequestCardProps {
  config: ChainConfig;
  review: AdapterInboxReview;
  account?: Address;
  txState: TxState;
  txCancelled: boolean;
  onSign: () => void;
  onDismiss: () => void;
  onConnectWallet?: () => void;
  onSwitchNetwork?: (chainId: number) => void;
  onRetry?: () => void;
  onResetTx?: () => void;
  /** Optional trailing content such as the paste-another-link disclosure. */
  footer?: ReactNode;
  /** Prefills the typed confirmation, for tests and story views. */
  initialConfirmText?: string;
}

function CheckRow({ check }: { check: AdapterCheck }) {
  const display = checkStatusDisplay(check.status);
  const symbolClass = display.symbol === "ok" ? "" : display.symbol === "danger" ? " ws-check-danger" : " ws-check-neutral";
  return (
    <div role="listitem" className="ws-decision-check" data-check-id={check.id} data-check-status={check.status}>
      <span className={`ws-check-symbol${symbolClass}`} aria-hidden="true">
        <Icon name={check.status === "pass" ? "check" : check.status === "fail" ? "close" : "clock"} />
      </span>
      <div>
        <div className="ws-check-heading">
          <h3>{check.label}</h3>
          <div className="flow-tags">
            {check.heuristic && <span className="badge">Heuristic</span>}
            <Status label={display.label} kind={display.kind} />
          </div>
        </div>
        <p>
          {check.reason}
          {check.link && check.status === "pass" && (
            <>
              {" "}
              <a className="text-link" href={check.link} target="_blank" rel="noreferrer noopener">
                Read the source <Icon name="external" />
              </a>
            </>
          )}
        </p>
      </div>
    </div>
  );
}

/**
 * Owner review card for an agent-built adapter. Every claim comes from the browser's own checks and the vault's own
 * settings, never from the agent's bundle. Approving signs one call to the owner's vault: setAdapter(adapter, true).
 */
export function AdapterRequestCard({
  config,
  review,
  account,
  txState,
  txCancelled,
  onSign,
  onDismiss,
  onConnectWallet,
  onSwitchNetwork,
  onRetry,
  onResetTx,
  footer,
  initialConfirmText = "",
}: AdapterRequestCardProps) {
  const { result, mode } = review;
  const { verified, report, risk, alreadyEnabled, stateChanged, blockNumber, mainnetSuppressed, transaction } = result;
  const { proposal, payload } = verified;
  const confirmKey = `${verified.digest}:${review.recheckRevision ?? 0}`;
  const [typedRecord, setTypedRecord] = useState({ key: "", value: "" });
  const typed = typedRecord.key === confirmKey ? typedRecord.value : initialConfirmText;

  const tier = report.tier;
  const tierDisplay = adapterTierDisplay(tier);
  const tierNotice = adapterTierNotice(tier);
  const headline = adapterHeadline(payload.purpose);
  const isReporterSigned = !same(proposal.proposer, proposal.operator);
  const sourceCheck = report.checks.find((check) => check.id === "source");
  const offPairs = uncheckedPairs(risk);

  const blocked = tier === "blocked" || tier === "incomplete";
  const unreviewed = tier === "checks-passed";
  /** Whether this card offers a sign button at all. Blocked, mainnet-suppressed and already-on adapters never do. */
  const offersSigning = !blocked && !mainnetSuppressed && !alreadyEnabled;
  const needsTypedConfirm = offersSigning && unreviewed;
  const typedOk = !needsTypedConfirm || adapterConfirmMatches(payload.adapter, typed);
  const phase = txFlowPhase(txState);
  const txHash = txHashOf(txState);
  const readyToSign = offersSigning && mode === "ready" && Boolean(transaction) && typedOk && phase === "editing";
  const signDisabledReason = !offersSigning
    ? undefined
    : mode !== "ready"
      ? "Connect the vault owner wallet on this network to sign."
      : !transaction
        ? "The call could not be prepared. Reopen this request."
        : !typedOk
          ? "Type the adapter's short address above first."
          : undefined;

  const data = encodeSetAdapter(payload.adapter, true);
  const finePrintRows: [string, string][] = [
    ["Vault", proposal.vault],
    ["Function", "setAdapter(address,bool)"],
    ["Adapter", payload.adapter],
    ["Enabled", "true"],
    ["Calldata", data],
    ["Codehash your agent sent", payload.codehash],
    ["Codehash read now", report.liveCodehash ?? "No code"],
    ["Route encoding", payload.routeEncoding],
    ...(payload.routeVectors?.length
      ? ([["Route test vectors", payload.routeVectors.join(" ")]] as [string, string][])
      : []),
    ["Source link from your agent", payload.sourceUrl],
    ["Request kind", proposal.kind],
    ["Request nonce", proposal.nonce.toString()],
    ["Agent operator", proposal.operator],
    ["Signed by", isReporterSigned ? `Authorized reporter · ${proposal.proposer}` : `Operator · ${proposal.proposer}`],
    ["Prepared at block", proposal.basedOnBlock.toString()],
    ["Checked at block", blockNumber.toString()],
    ["State check", stateChanged ? "Changed since agent asked" : "Unchanged since agent asked"],
    ["Proposal digest", verified.digest],
    ["Signer", account ?? "Not connected"],
  ];

  if (phase === "in-flight") {
    return (
      <FlowInFlightCard
        config={config}
        status={txState.status === "pending" ? "pending" : "signing"}
        hash={txHash}
        artwork={art.customAgentFarmhand}
        title="Adding the adapter to your vault…"
      />
    );
  }
  if (phase === "confirmed") {
    return (
      <FlowDoneScene
        config={config}
        hash={txHash}
        eyebrow="Request confirmed on-chain"
        title="Adapter added to your vault"
        artwork={art.customAgentFarmhand}
        summary={
          <p>
            Your vault can now use adapter {shortAddress(payload.adapter)}, but only under a permission you sign. Turn it off
            anytime from the Adapters page.
          </p>
        }
        primary={{ label: "Open adapters", href: vaultHref("/adapters", proposal.vault) }}
        secondary={{ label: "Back to your vault", href: vaultHref("/vault", proposal.vault) }}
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
        fallback={{ label: "Open adapters", href: vaultHref("/adapters", proposal.vault) }}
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
      data-byo-state="adapter"
      data-adapter-tier={tier}
      data-adapter-mode={mode}
      data-state-changed={stateChanged ? "true" : "false"}
    >
      <header className="barn-hero-rail">
        <ByoBadge showArt compact />
        <div className="actions">
          <span className="badge">{ADAPTER_KIND_LABEL}</span>
          {stateChanged && <Status label="Vault changed" kind="warning" />}
          <Status label={tierDisplay.label} kind={tierDisplay.kind} />
        </div>
      </header>

      <div className="byo-section-body">
        {review.recheckNotice && <Notice kind="warning">{review.recheckNotice}</Notice>}

        <div className="byo-request-head">
          <h2>{headline}</h2>
          <p className="small muted">
            Request expires {formatGrantEndDate(proposal.expiresAt)} · Signed by{" "}
            {isReporterSigned ? "authorized agent reporter" : "agent operator"} · Vault{" "}
            <AddressText config={config} address={proposal.vault} />
          </p>
        </div>

        <Notice kind={tierNotice.kind}>
          <strong>{tierDisplay.label}.</strong> {tierNotice.text}
        </Notice>

        {mainnetSuppressed && !blocked && (
          <Notice kind="danger">
            <strong>Testnet only.</strong> Only adapters reviewed by Frog Farm can be added on {config.name}.
          </Notice>
        )}
        {alreadyEnabled && !blocked && (
          <Notice kind="info">
            <strong>Already on.</strong> This adapter is already enabled for this vault. There is nothing to sign.
          </Notice>
        )}
        {stateChanged && !alreadyEnabled && (
          <Notice kind="warning">
            <strong>The vault changed since your agent asked.</strong> The adapter setting moved between block{" "}
            <span className="mono">{proposal.basedOnBlock.toString()}</span> and block{" "}
            <span className="mono">{blockNumber.toString()}</span>.
          </Notice>
        )}

        <MetricTileGrid columns={2} ariaLabel="Adapter summary">
          <MetricTile label="ADAPTER" value={<AddressText config={config} address={payload.adapter} />} compact>
            <p className="small muted">
              {sourceCheck?.status === "pass" && sourceCheck.link ? (
                <a className="text-link" href={sourceCheck.link} target="_blank" rel="noreferrer noopener">
                  Read the source on Sourcify <Icon name="external" />
                </a>
              ) : (
                "Source not verified on Sourcify"
              )}
            </p>
          </MetricTile>
          <MetricTile
            label="TRADES"
            value={
              <span className="flow-tags">
                {risk.pairs.map((pair) => (
                  <TokenPair key={`${pair.tokenIn}:${pair.tokenOut}`} from={pair.inSymbol} to={pair.outSymbol} size="sm" />
                ))}
              </span>
            }
            compact
          >
            <p className="small muted">Only through a permission you sign</p>
          </MetricTile>
        </MetricTileGrid>

        {!blocked && (
          <div className="hire-contract-box" data-adapter-risk-line>
            <span className="fh-qa-kicker">WHAT IT CAN DO</span>
            <p className="hire-contract-sentence">{adapterRiskLine(risk)}</p>
          </div>
        )}
        {!blocked && offPairs.length > 0 && (
          <Notice kind="danger">
            <strong>No price floor on {offPairs.join(", ")}.</strong> The price check is off for a token in this pair, so the
            line above does not cover it.
          </Notice>
        )}

        <div>
          <span className="fh-qa-kicker">CHECKS YOUR BROWSER RAN</span>
          <div role="list" className="ws-decision-checks" aria-label="Adapter checks">
            {report.checks.map((check) => (
              <CheckRow key={check.id} check={check} />
            ))}
          </div>
        </div>

        {needsTypedConfirm && (
          <label className="field byo-danger-confirm">
            <span>Type the adapter&apos;s short address {adapterConfirmPhrase(payload.adapter)} to add it</span>
            <input
              type="text"
              className="input mono"
              autoComplete="off"
              spellCheck={false}
              placeholder={adapterConfirmPhrase(payload.adapter)}
              value={typed}
              onChange={(e) => setTypedRecord({ key: confirmKey, value: e.target.value })}
            />
          </label>
        )}

        {offersSigning && (
          <WalletPreview
            heading="Before your wallet opens"
            whatThisDoes={`Turns on adapter ${shortAddress(payload.adapter)} for your vault. It can trade only under a permission you sign.`}
            targetAddress={proposal.vault}
            targetLabel="your vault"
            fundsMovedSummary="None · only your wallet can withdraw"
            estimatedFeeLabel={review.estimatedFeeLabel}
            chainName={config.name}
            cancelled={txCancelled}
            finePrintRows={finePrintRows}
          />
        )}
        {!offersSigning && (
          <details className="game-fine-print">
            <summary>Read the fine print · exact contract details</summary>
            <div className="game-fine-print-body">
              <Kv
                rows={finePrintRows.map(([label, value]) => [
                  label,
                  <span key={label} className="mono break">
                    {value}
                  </span>,
                ])}
              />
            </div>
          </details>
        )}

        {txState.status === "failed" && !txCancelled && <Notice kind="danger">{txState.error}</Notice>}

        <div className="actions">
          {offersSigning && mode === "connect-wallet" && (
            <button type="button" className="game-btn game-btn-gold" onClick={() => onConnectWallet?.()}>
              <Icon name="wallet" /> Connect owner wallet
            </button>
          )}
          {offersSigning && mode === "switch-network" && onSwitchNetwork && (
            <button type="button" className="game-btn game-btn-gold" onClick={() => onSwitchNetwork(config.id)}>
              Use {config.name}
            </button>
          )}
          {offersSigning && mode === "ready" && (
            <button type="button" className="game-btn game-btn-gold" disabled={!readyToSign} onClick={onSign}>
              <Icon name="permit" /> Add adapter in your wallet
            </button>
          )}
          {tier === "incomplete" && onRetry && (
            <button type="button" className="game-btn game-btn-wood" onClick={onRetry}>
              Run checks again
            </button>
          )}
          <button type="button" className="game-btn game-btn-parchment" onClick={onDismiss}>
            Dismiss
          </button>
        </div>
        {signDisabledReason && mode === "ready" && <small className="barn-disabled-reason">{signDisabledReason}</small>}

        {footer}
      </div>
    </section>
  );
}
