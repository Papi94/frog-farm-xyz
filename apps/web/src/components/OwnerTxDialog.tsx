"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import type { Address, Hex } from "viem";
import { usePublicClient } from "wagmi";
import type { ArtAsset } from "@/art/manifest";
import type { ChainConfig } from "@/config/chains";
import { formatNativeValue } from "@/lib/format";
import { useTx } from "@/lib/hooks";
import { txFlowPhase, txHashOf, type NextStepLink } from "@/lib/journey";
import { estimateNetworkFee } from "@/lib/networkFee";
import { describeRevert } from "@/lib/revert";
import { wasSubmitted, type TxOutcome } from "@/lib/tx";
import { DecodedCalls } from "./DecodedCalls";
import { FlowInFlightCard, FlowRevertedCard, FlowUnconfirmedCard } from "./SignedFlowState";
import { Modal, Notice, PoliteStatus, Receipt, TxStatus } from "./ui";

export interface OwnerDialogLockState {
  closeDisabled: boolean;
  requiresExplicitReset: boolean;
  canStartOver: boolean;
}

/**
 * Keeps an in-flight or unconfirmed owner transaction dialog locked so closing cannot
 * accidentally re-submit (for example deploying a second vault). An unconfirmed broadcast
 * requires an explicit owner acknowledgement before resetting.
 */
export function ownerDialogLockState(input: {
  phase: ReturnType<typeof txFlowPhase>;
  busy: boolean;
  keepOpenWhileBusy: boolean;
  unconfirmedAck: boolean;
}): OwnerDialogLockState {
  if (input.phase === "in-flight" || (input.keepOpenWhileBusy && input.busy)) {
    return { closeDisabled: true, requiresExplicitReset: false, canStartOver: false };
  }
  if (input.phase === "unconfirmed") {
    return {
      closeDisabled: !input.unconfirmedAck,
      requiresExplicitReset: true,
      canStartOver: input.unconfirmedAck,
    };
  }
  return { closeDisabled: false, requiresExplicitReset: false, canStartOver: false };
}

/**
 * Reviews one owner transaction: a receipt of every field, every call decoded from the exact calldata with the raw
 * bytes one click down, an eth_call simulation from the owner, and
 * then the wallet signature. While in flight it swaps to a calm confirmation view, and after confirmation it displays a
 * clear next-step scene rather than dropping the owner back into the form.
 */
export function OwnerTxDialog({
  title,
  receiptTitle,
  rows,
  config,
  account,
  to,
  data,
  value = 0n,
  simulate,
  initialSimulation,
  canSign,
  send,
  onClose,
  onUnconfirmedReset,
  onSubmitted,
  seal,
  signReady = true,
  showRawCalldata = true,
  vault,
  tokens,
  keepOpenWhileBusy = false,
  reviewSummary,
  artwork,
  renderConfirmed,
  onCheckAgain,
  unconfirmedFallback,
  children,
}: {
  title: string;
  receiptTitle: string;
  rows: [string, ReactNode][];
  config: ChainConfig;
  account?: Address;
  to: Address;
  data: Hex;
  value?: bigint;
  simulate?: () => Promise<unknown>;
  initialSimulation?: { ok: true } | { ok: false; error: string };
  canSign: boolean;
  send: () => Promise<Hex>;
  onClose: () => void;
  onUnconfirmedReset?: () => void;
  onSubmitted?: (outcome: TxOutcome) => void;
  seal?: "granted" | "revoked";
  signReady?: boolean;
  showRawCalldata?: boolean;
  /** The owner's vault, so decoded calls to it read "your vault". */
  vault?: Address;
  /** Token metadata for decoding amounts, such as the vault's on-chain token reads. */
  tokens?: readonly { address: Address; symbol: string; decimals?: number }[];
  keepOpenWhileBusy?: boolean;
  reviewSummary?: ReactNode | ((locked: boolean) => ReactNode);
  artwork?: ArtAsset;
  renderConfirmed?: (outcome: Extract<TxOutcome, { kind: "confirmed" }>) => ReactNode;
  onCheckAgain?: () => void;
  unconfirmedFallback?: NextStepLink;
  children?: ReactNode;
}) {
  const client = usePublicClient({ chainId: config.id });
  const tx = useTx();
  const requestKey = JSON.stringify([config.id, account, to, data, value.toString()]);
  const [checked, setChecked] = useState<{ key: string; outcome: { ok: true } | { ok: false; error: string } } | undefined>(
    () => (initialSimulation ? { key: requestKey, outcome: initialSimulation } : undefined),
  );
  const simulation = checked?.key === requestKey ? checked.outcome : undefined;
  const [feeEstimate, setFeeEstimate] = useState<{ key: string; label?: string }>();
  const estimatedFee = feeEstimate?.key === requestKey ? feeEstimate.label : undefined;
  const [sent, setSent] = useState(false);
  const [unconfirmedAck, setUnconfirmedAck] = useState(false);
  const [confirmedOutcome, setConfirmedOutcome] = useState<Extract<TxOutcome, { kind: "confirmed" }>>();
  const [checkingAgain, setCheckingAgain] = useState(false);
  const transactionStatus = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let cancelled = false;
    if (!client || !account || !canSign) return;
    const run = simulate ?? (() => client.call({ account, to, data, value: value || undefined }));
    Promise.resolve().then(run)
      .then(() => !cancelled && setChecked({ key: requestKey, outcome: { ok: true } }))
      .catch((error: unknown) => !cancelled && setChecked({ key: requestKey, outcome: { ok: false, error: describeRevert(error) } }));
    void estimateNetworkFee(client, { account, to, data, value }, config.chain.nativeCurrency).then((fee) => {
      if (!cancelled) setFeeEstimate({ key: requestKey, label: fee?.label });
    });
    return () => {
      cancelled = true;
    };
  }, [client, account, to, data, value, canSign, simulate, requestKey, config.chain.nativeCurrency]);

  const sign = async () => {
    if (!canSign || !signReady || simulation?.ok !== true || sent) return;
    transactionStatus.current?.focus();
    const outcome = await tx.run(config.id, send);
    if (wasSubmitted(outcome)) {
      setSent(true);
      if (outcome.kind === "confirmed") setConfirmedOutcome(outcome);
      onSubmitted?.(outcome);
    }
  };

  const phase = txFlowPhase(tx.state);
  const hash = txHashOf(tx.state);

  useEffect(() => {
    // Each phase swaps the status panel for a new element; keep keyboard and screen-reader focus on the current one.
    if (phase !== "editing") transactionStatus.current?.focus();
  }, [phase]);
  const lock = ownerDialogLockState({ phase, busy: tx.busy, keepOpenWhileBusy, unconfirmedAck });
  const showCustomDone = phase === "confirmed" && confirmedOutcome && renderConfirmed;

  const handleCheckAgain = async () => {
    if (!onCheckAgain) return;
    setCheckingAgain(true);
    try {
      await Promise.resolve(onCheckAgain());
    } finally {
      setCheckingAgain(false);
    }
  };

  return (
    <Modal
      title={phase === "confirmed" ? "Confirmed on-chain" : phase === "in-flight" ? "Sending to the chain" : title}
      onClose={lock.requiresExplicitReset ? () => { if (lock.canStartOver) { onUnconfirmedReset?.(); onClose(); } } : onClose}
      closeDisabled={lock.closeDisabled}
      footer={
        showCustomDone ? (
          <button type="button" className="game-btn game-btn-wood game-btn-sm" onClick={onClose}>
            Close
          </button>
        ) : phase === "in-flight" ? (
          <span className="small muted">Waiting for confirmation…</span>
        ) : phase === "unconfirmed" ? (
          <div className="stack" style={{ width: "100%" }}>
            <label className="flow-check">
              <input
                type="checkbox"
                checked={unconfirmedAck}
                onChange={(e) => setUnconfirmedAck(e.target.checked)}
              />
              <span className="small">I checked the explorer and confirmed this transaction did not go through.</span>
            </label>
            <button
              type="button"
              className="game-btn game-btn-wood game-btn-sm"
              disabled={!lock.canStartOver}
              onClick={() => {
                onUnconfirmedReset?.();
                onClose();
              }}
            >
              I checked, start over
            </button>
          </div>
        ) : phase === "reverted" ? (
          <button type="button" className="game-btn game-btn-wood" onClick={onClose}>
            Close
          </button>
        ) : (
          <>
            <button type="button" className="btn btn-secondary" onClick={onClose} disabled={lock.closeDisabled}>
              {sent ? "Close" : "Back"}
            </button>
            <button type="button" className="btn btn-primary" onClick={sign} disabled={!canSign || !signReady || simulation?.ok !== true || tx.busy || sent}>
              Sign with owner wallet
            </button>
          </>
        )
      }
    >
      {phase === "in-flight" ? (
        <div ref={transactionStatus} tabIndex={-1} role="group" aria-label="Transaction status">
          <FlowInFlightCard config={config} status={tx.state.status === "pending" ? "pending" : "signing"} hash={hash} artwork={artwork} />
        </div>
      ) : showCustomDone ? (
        <div ref={transactionStatus} tabIndex={-1} role="group" aria-label="Transaction status">
          {renderConfirmed(confirmedOutcome)}
        </div>
      ) : phase === "unconfirmed" && hash ? (
        <div ref={transactionStatus} tabIndex={-1} role="group" aria-label="Transaction status">
          <FlowUnconfirmedCard
            config={config}
            hash={hash}
            detail={tx.state.status === "unconfirmed" ? tx.state.error : undefined}
            checking={checkingAgain}
            onCheckAgain={() => void handleCheckAgain()}
            fallback={unconfirmedFallback}
            onNavigate={onClose}
          />
        </div>
      ) : phase === "reverted" ? (
        <div ref={transactionStatus} tabIndex={-1} role="group" aria-label="Transaction status">
          <FlowRevertedCard
            config={config}
            hash={hash}
            error={tx.state.status === "failed" ? tx.state.error : "Transaction reverted on-chain."}
            onReset={onClose}
            resetLabel="Close and start fresh"
          />
        </div>
      ) : (
        <div className="stack flow-review">
          {typeof reviewSummary === "function" ? reviewSummary(tx.busy || sent) : reviewSummary}
          <Receipt
            eyebrow={`Owner transaction · ${config.name} · chain ${config.id}`}
            title={receiptTitle}
            rows={[
              ...rows,
              ["Signer", <span key="account" className="mono break">{account ?? "Not connected"}</span>],
              ["To", <span key="to" className="mono break">{to}</span>],
              ["Value", value === 0n ? `0 ${config.nativeSymbol}` : formatNativeValue(value, config.chain.nativeCurrency)],
              ...(estimatedFee ? ([["Estimated network fee", `≈ ${estimatedFee}`]] as [string, ReactNode][]) : []),
            ]}
            footer="Built locally from your input. Nothing is signed until you confirm in your wallet."
          />
          {children}
          <DecodedCalls config={config} vault={vault} tokens={tokens} to={to} value={value} data={data} showRaw={showRawCalldata} />
          <PoliteStatus>{!canSign ? "Signing is unavailable." : !simulation ? "Simulating the exact call."
            : simulation.ok ? "Simulation of the exact call succeeded." : `Simulation reverted: ${simulation.error}`}</PoliteStatus>
          {!canSign && <Notice kind="info">Signing is unavailable here: connect the owner wallet on {config.name}.</Notice>}
          {canSign && !simulation && <Notice kind="info">Simulating with eth_call from your account…</Notice>}
          {simulation?.ok && <Notice kind="success">Simulation of this exact call succeeded.</Notice>}
          {simulation && !simulation.ok && <Notice kind="danger" announce={false}>Simulation reverted: {simulation.error}</Notice>}
          <div ref={transactionStatus} tabIndex={-1} role="group" aria-label="Transaction status">
            <TxStatus config={config} state={tx.state} seal={seal} />
          </div>
        </div>
      )}
    </Modal>
  );
}
