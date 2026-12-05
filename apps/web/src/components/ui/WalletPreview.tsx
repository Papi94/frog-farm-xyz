"use client";

import "@/styles/primitives.css";
import type { ReactNode } from "react";
import { Icon } from "@/components/icons";
import { Kv, Notice, Status } from "@/components/ui";
import { shortAddress } from "@/lib/format";

export interface WalletBalanceChange {
  symbol: string;
  before: string;
  after: string;
  delta?: string;
}

export interface WalletPreviewProps {
  /** Short heading, defaults to "Before MetaMask opens". */
  heading?: string;
  /** Plain one-sentence explanation of the on-chain change. */
  whatThisDoes: string;
  /** Exact contract address MetaMask will interact with. */
  targetAddress: string;
  /** Human label for targetAddress, e.g. "your vault" or "tUSDC token contract". */
  targetLabel?: string;
  /** Exact token balance changes, or empty / omitted when no funds move. */
  fundsMoved?: readonly WalletBalanceChange[];
  /** Explicit plain summary when fundsMoved is empty; defaults to "None". */
  fundsMovedSummary?: string;
  /** Estimated network fee label from estimateNetworkFee, e.g. "0.06 HBAR". Omitted when unknown. */
  estimatedFeeLabel?: string;
  /** Network name shown on the preview badge, e.g. "Hedera testnet". */
  chainName?: string;
  /** True when the owner cancelled the last MetaMask prompt. Shown once next to signing. */
  cancelled?: boolean;
  /** Optional fresh test-token symbol to explain why MetaMask may say "Sending Unknown". */
  unknownTokenHintSymbol?: string;
  /** Card layout for review steps or compact strip beneath action grids. */
  variant?: "card" | "strip";
  /** Optional collapsible fine-print rows for exact contract details. */
  finePrintRows?: readonly [string, string][];
}

/**
 * Shared pre-MetaMask preview primitive so owners know what the generic "Transaction request" prompt changes on-chain,
 * whether funds leave the vault, and the estimated network fee before signing.
 */
export function WalletPreview({
  heading = "Before your wallet opens",
  whatThisDoes,
  targetAddress,
  targetLabel = "your vault",
  fundsMoved,
  fundsMovedSummary = "None",
  estimatedFeeLabel,
  chainName,
  cancelled = false,
  unknownTokenHintSymbol,
  variant = "card",
  finePrintRows,
}: WalletPreviewProps) {
  const shortTarget = shortAddress(targetAddress);
  const feeText = estimatedFeeLabel
    ? `Estimated network fee about ${estimatedFeeLabel}`
    : "Network fee estimated when your wallet opens";

  const walletLine = `Transaction request · Interacting with ${targetLabel} ${shortTarget} · ${feeText}`;

  if (variant === "strip") {
    return (
      <div className="ff-wallet-strip" role="region" aria-label={heading}>
        <div className="ff-wallet-strip-copy">
          <p className="small">
            <strong>{heading}:</strong> {whatThisDoes}
          </p>
          <p className="small muted">Your wallet will show: {walletLine}.</p>
          {cancelled && (
            <p className="small" role="status">
              <strong>You cancelled in your wallet. Nothing was sent.</strong>
            </p>
          )}
        </div>
        <span className="badge badge-info">
          <Icon name="wallet" /> Wallet preview
        </span>
      </div>
    );
  }

  const hasMovements = Boolean(fundsMoved && fundsMoved.length > 0);

  return (
    <section className="ff-wallet-card" aria-label={heading}>
      <div className="ff-wallet-head">
        <div>
          <span className="barn-kicker">
            <Icon name="wallet" /> {heading}
          </span>
          <p className="small">{whatThisDoes}</p>
        </div>
        <div className="actions">
          {chainName && <span className="badge">{chainName}</span>}
          <Status label="Owner wallet only" kind="info" />
        </div>
      </div>

      <Kv
        rows={[
          [
            "Funds moved",
            hasMovements ? (
              <div className="ff-wallet-moves">
                {fundsMoved!.map((change) => (
                  <div key={change.symbol} className="mono">
                    {change.symbol}: {change.before} to {change.after}
                    {change.delta ? ` · ${change.delta}` : ""}
                  </div>
                ))}
              </div>
            ) : (
              <strong>{fundsMovedSummary}</strong>
            ),
          ],
          ["What your wallet will show", walletLine],
          [
            "Target contract",
            <span key="target" className="mono">
              {targetAddress}
            </span>,
          ],
          ...(estimatedFeeLabel
            ? ([
                [
                  "Estimated network fee",
                  <span key="fee" className="mono">
                    about {estimatedFeeLabel}
                  </span>,
                ],
              ] as [string, ReactNode][])
            : []),
        ]}
      />

      {unknownTokenHintSymbol && (
        <p className="small muted">
          Your wallet can display fresh test tokens as Unknown until you add {unknownTokenHintSymbol} to your wallet.
        </p>
      )}

      {cancelled && (
        <Notice kind="warning">
          <strong>You cancelled in your wallet. Nothing was sent.</strong>
        </Notice>
      )}

      {finePrintRows && finePrintRows.length > 0 && (
        <details className="game-fine-print">
          <summary>Read the fine print · exact contract details</summary>
          <div className="game-fine-print-body">
            <Kv
              rows={finePrintRows.map(([label, value], index) => [
                label,
                <span key={`${label}-${index}`} className="mono">
                  {value}
                </span>,
              ])}
            />
          </div>
        </details>
      )}
    </section>
  );
}
