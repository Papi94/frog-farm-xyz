"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import type { Address, Hex } from "viem";
import { usePublicClient } from "wagmi";
import type { ChainConfig } from "@/config/chains";
import { formatNativeValue } from "@/lib/format";
import { useTx } from "@/lib/hooks";
import { describeRevert } from "@/lib/revert";
import { wasSubmitted, type TxOutcome } from "@/lib/tx";
import { Modal, Notice, PoliteStatus, Receipt, TxStatus } from "./ui";

/**
 * Reviews one owner transaction: a receipt of every field, the raw calldata, an eth_call simulation from the owner, and
 * then the wallet signature. A submitted transaction closes the review so it cannot be re-signed blindly.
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
  canSign,
  send,
  onClose,
  onSubmitted,
  seal,
  signReady = true,
  showRawCalldata = true,
  keepOpenWhileBusy = false,
  reviewSummary,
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
  canSign: boolean;
  send: () => Promise<Hex>;
  onClose: () => void;
  onSubmitted?: (outcome: TxOutcome) => void;
  seal?: "granted" | "revoked";
  signReady?: boolean;
  showRawCalldata?: boolean;
  keepOpenWhileBusy?: boolean;
  reviewSummary?: ReactNode | ((locked: boolean) => ReactNode);
  children?: ReactNode;
}) {
  const client = usePublicClient({ chainId: config.id });
  const tx = useTx();
  const requestKey = JSON.stringify([config.id, account, to, data, value.toString()]);
  const [checked, setChecked] = useState<{ key: string; outcome: { ok: true } | { ok: false; error: string } }>();
  const simulation = checked?.key === requestKey ? checked.outcome : undefined;
  const [sent, setSent] = useState(false);
  const transactionStatus = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let cancelled = false;
    if (!client || !account || !canSign) return;
    const run = simulate ?? (() => client.call({ account, to, data, value: value || undefined }));
    Promise.resolve().then(run)
      .then(() => !cancelled && setChecked({ key: requestKey, outcome: { ok: true } }))
      .catch((error: unknown) => !cancelled && setChecked({ key: requestKey, outcome: { ok: false, error: describeRevert(error) } }));
    return () => {
      cancelled = true;
    };
  }, [client, account, to, data, value, canSign, simulate, requestKey]);

  const sign = async () => {
    if (!canSign || !signReady || simulation?.ok !== true || sent) return;
    transactionStatus.current?.focus();
    const outcome = await tx.run(config.id, send);
    if (wasSubmitted(outcome)) {
      setSent(true);
      onSubmitted?.(outcome);
    }
  };

  const locked = keepOpenWhileBusy && tx.busy;
  return (
    <Modal
      title={title}
      onClose={onClose}
      closeDisabled={locked}
      footer={
        <>
          <button type="button" className="btn btn-secondary" onClick={onClose} disabled={locked}>
            {sent ? "Close" : "Back"}
          </button>
          <button type="button" className="btn btn-primary" onClick={sign} disabled={!canSign || !signReady || simulation?.ok !== true || tx.busy || sent}>
            Sign with owner wallet
          </button>
        </>
      }
    >
      <div className="stack flow-review">
        {typeof reviewSummary === "function" ? reviewSummary(tx.busy || sent) : reviewSummary}
        <Receipt
          eyebrow={`Owner transaction · ${config.name} (${config.id})`}
          title={receiptTitle}
          rows={[
            ...rows,
            ["Signer", <span key="account" className="mono break">{account ?? "Not connected"}</span>],
            ["To", <span key="to" className="mono break">{to}</span>],
            ["Value", value === 0n ? "0" : formatNativeValue(value, config.chain.nativeCurrency)],
          ]}
          footer="Built locally from your input. Nothing is signed until you confirm in your wallet."
        />
        {children}
        {showRawCalldata && (
          <details className="flow-envelope">
            <summary>Raw calldata ({(data.length - 2) / 2} bytes)</summary>
            <pre className="ff-raw" tabIndex={0} role="region" aria-label="Raw transaction bytes">{data}</pre>
          </details>
        )}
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
    </Modal>
  );
}
