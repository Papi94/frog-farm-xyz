"use client";

import type { ReactNode } from "react";
import type { Address } from "viem";
import type { ChainConfig } from "@/config/chains";
import { dripConfig } from "@/lib/drip";
import { renderPlanCatalogLine } from "@/lib/reports/catalog";
import {
  formatWalletBalanceItems,
  isTestFundsAvailable,
  testFundsSummaryLine,
  type TestnetWalletFundsEvaluation,
} from "@/lib/walletFunds";
import { FaucetCard } from "./FaucetCard";
import { AddressText, Modal, Status } from "./ui";

/** Dialog registry kind for the test funds modal, so its own open state never suppresses its auto-open. */
export const TEST_FUNDS_DIALOG_KIND = "test-funds";

export interface TestFundsModalViewProps {
  config: ChainConfig;
  account?: Address;
  evaluation: TestnetWalletFundsEvaluation;
  nativeBalance?: bigint;
  tokenBalances?: Readonly<Record<string, bigint | undefined>>;
  checkingBalances?: boolean;
  onRecheckBalances?: () => void;
  onClaimed?: () => void;
  onClose: () => void;
  /** Set when the wallet has no vault yet: the dialog then hands off to creating one. */
  onCreateVault?: () => void;
  /** Optional slot override for deterministic unit rendering without live queries. */
  faucetSlot?: ReactNode;
}

/**
 * Pure presentation for the closable testnet funds modal.
 * Never renders on mainnets (8453, 295) or chains without a configured drip/faucet.
 * FaucetCard reads native gas itself and never prompts for a signature, transaction, or network switch until the
 * wallet's gas on this chain is known and above zero.
 */
export function TestFundsModalView({
  config,
  account,
  evaluation,
  nativeBalance,
  tokenBalances,
  checkingBalances = false,
  onRecheckBalances,
  onClaimed,
  onClose,
  onCreateVault,
  faucetSlot,
}: TestFundsModalViewProps) {
  if (!isTestFundsAvailable(config)) return null;

  const title = renderPlanCatalogLine("plan-test-funds-title");
  const honestyBadge = renderPlanCatalogLine("plan-test-funds-testnet-honesty");
  const summaryLine = testFundsSummaryLine(config, evaluation);
  const flowNote = dripConfig(config)
    ? renderPlanCatalogLine("plan-test-funds-hedera-note")
    : renderPlanCatalogLine("plan-test-funds-base-gas-note");
  const closeLabel = renderPlanCatalogLine("plan-test-funds-close");
  const recheckLabel = renderPlanCatalogLine("plan-test-funds-recheck");
  const balanceItems = formatWalletBalanceItems(config, nativeBalance, tokenBalances);

  return (
    <Modal
      title={title}
      dialogKind={TEST_FUNDS_DIALOG_KIND}
      onClose={onClose}
      footer={
        <>
          {onRecheckBalances && (
            <button
              type="button"
              className="game-btn game-btn-parchment game-btn-sm"
              disabled={checkingBalances}
              onClick={onRecheckBalances}
            >
              {checkingBalances ? "Checking…" : recheckLabel}
            </button>
          )}
          <button type="button" className="game-btn game-btn-wood" onClick={onClose}>
            {closeLabel}
          </button>
          {onCreateVault && (
            <button
              type="button"
              // Gold only once the wallet has gas: with none, creating a vault cannot go through yet.
              className={`game-btn ${nativeBalance !== undefined && nativeBalance > 0n ? "game-btn-gold" : "game-btn-wood"}`}
              data-test-funds-next="create-vault"
              onClick={onCreateVault}
            >
              {renderPlanCatalogLine("plan-onboard-next-create-vault")}
            </button>
          )}
        </>
      }
    >
      <div className="ff-test-funds-body" data-test-funds-modal="open" data-chain-id={config.id}>
        <div className="ff-test-funds-head">
          <div className="ff-test-funds-wallet">
            <span className="small muted">{config.name}</span>
            {account && <AddressText config={config} address={account} />}
          </div>
          <Status label={honestyBadge} kind="warning" />
        </div>

        <p className="ff-test-funds-lead">{summaryLine}</p>

        {balanceItems.length > 0 && (
          <ul className="ff-test-funds-balances" aria-label="Wallet balances">
            {balanceItems.map((item) => (
              <li
                key={item.symbol}
                className={`ff-test-funds-chip${item.isZero ? " is-empty" : ""}`}
                data-balance-zero={item.isZero ? "true" : "false"}
              >
                <span className="mono">{item.label}</span>
              </li>
            ))}
          </ul>
        )}

        <p className="small muted ff-test-funds-note">{flowNote}</p>

        {faucetSlot ?? (
          <FaucetCard variant="inline" onClaimed={onClaimed} />
        )}
      </div>
    </Modal>
  );
}
