"use client";

import { canOfferOracleOptOut } from "@/lib/vaultSafety";

import Link from "next/link";
import { useCallback, useEffect, useId, useRef, useState, type FormEvent, type ReactNode, type RefObject } from "react";
import { isAddress, zeroAddress, type Address, type Hex } from "viem";
import { art } from "@/art/manifest";
import type { ChainConfig } from "@/config/chains";
import {
  buildAllowTokenCall,
  buildAllowTokenPriceCheckOffCall,
  decodeAllowTokenCall,
  type AllowTokenPlan,
  type PriceCheckOffAllowTokenPlan,
} from "@/lib/allowToken";
import type { DepositPreview } from "@/lib/deposit";
import {
  decodeDepositCall,
  sendReviewedDeposit,
  submitDepositReview,
  validateDepositForm,
  type DepositAssetOption,
  type DepositPrepareFn,
  type DepositReviewSubmission,
  type DepositSimulateFn,
} from "@/lib/depositForm";
import { errorMessage } from "@/lib/errors";
import { formatBps, formatDuration, formatTokenAmount, shortAddress } from "@/lib/format";
import { byoChainAvailability } from "@/lib/farmhandRoster";
import { nextStepAfter } from "@/lib/journey";
import { chainlinkOffLine } from "@/lib/protections";
import { amountText } from "@/lib/tokens";
import type { TokenSettingInput } from "@/lib/vaultCalls";
import { vaultHref } from "./FarmContext";
import { Icon } from "./icons";
import { OwnerTxDialog } from "./OwnerTxDialog";
import { FlowDoneScene } from "./SignedFlowState";
import { AddressText, FieldError, fieldErrorProps, Notice, TokenChip } from "./ui";

export interface DepositPercentPreset {
  id: "25" | "50" | "100";
  label: "25%" | "50%" | "Max";
  rawAmount?: bigint;
  inputValue?: string;
}

/**
 * Computes balance-based quick deposit presets (25%, 50%, Max) in exact bigint token units
 * so small testnet balances like 0.001 WETH always get working presets.
 */
export function buildDepositPercentPresets(
  token?: Pick<DepositAssetOption, "decimals" | "walletBalance">,
): DepositPercentPreset[] {
  const balance = token?.walletBalance;
  const decimals = token?.decimals;
  const share = (pct: bigint): { rawAmount?: bigint; inputValue?: string } => {
    if (balance === undefined || decimals === undefined || balance <= 0n) return {};
    const raw = pct === 100n ? balance : (balance * pct) / 100n;
    if (raw <= 0n) return {};
    return { rawAmount: raw, inputValue: formatTokenAmount(raw, decimals) };
  };
  return [
    { id: "25", label: "25%", ...share(25n) },
    { id: "50", label: "50%", ...share(50n) },
    { id: "100", label: "Max", ...share(100n) },
  ];
}

export interface WatchAssetRequest {
  method: "wallet_watchAsset";
  params: {
    type: "ERC20";
    options: {
      address: Address;
      symbol: string;
      decimals: number;
    };
  };
}

export interface Eip1193Requester {
  request: (args: WatchAssetRequest) => Promise<unknown>;
}

/** Builds an EIP-747 wallet_watchAsset payload so MetaMask shows the token symbol instead of Unknown. */
export function buildWatchAssetParams(
  token: Pick<DepositAssetOption, "address" | "symbol" | "decimals">,
): WatchAssetRequest {
  return {
    method: "wallet_watchAsset",
    params: {
      type: "ERC20",
      options: {
        address: token.address,
        symbol: token.symbol.trim().slice(0, 11) || "TOKEN",
        decimals: token.decimals,
      },
    },
  };
}

/** Invokes wallet_watchAsset on an EIP-1193 provider and classifies the outcome cleanly. */
export async function requestWatchAsset(
  provider: Eip1193Requester | undefined,
  token: Pick<DepositAssetOption, "address" | "symbol" | "decimals">,
): Promise<"added" | "dismissed" | "unavailable"> {
  if (!provider) return "unavailable";
  try {
    const added = await provider.request(buildWatchAssetParams(token));
    return added ? "added" : "dismissed";
  } catch (error) {
    const code = typeof error === "object" && error !== null && "code" in error ? (error as { code?: unknown }).code : undefined;
    if (code === 4001) return "dismissed";
    return "unavailable";
  }
}

/** True when the connected wallet has zero balance of the chain's primary deposit token (or all known deposit tokens). */
export function needsDepositTokens(
  config: ChainConfig,
  tokens: readonly DepositAssetOption[],
  account?: Address,
): boolean {
  if (!account) return false;
  const stableAddress = config.stockTrader?.stableToken?.toLowerCase();
  const primary =
    (stableAddress ? tokens.find((t) => t.address.toLowerCase() === stableAddress) : undefined) ??
    tokens.find((t) => t.symbol === "tUSDC") ??
    tokens[0];
  if (primary && primary.walletBalance === 0n) return true;
  const known = tokens.filter((t) => t.walletBalance !== undefined);
  return known.length > 0 && known.every((t) => t.walletBalance === 0n);
}

export type DepositFormProps = {
  config: ChainConfig;
  vault: Address;
  vaultName: string;
  vaultOwner: Address;
  account?: Address;
  onChain: boolean;
  verified: boolean;
  isOwner: boolean;
  hasActiveFarmhand?: boolean;
  /** True only when the vault has an active GuardedUniswapV3Adapter enforcing on-chain pool safety checks. */
  hasGuardedAdapter?: boolean;
  tokens: readonly DepositAssetOption[];
  walletBalancesLoading?: boolean;
  customAddress?: string;
  onCustomAddressChange?: (value: string) => void;
  customToken?: DepositAssetOption | null;
  customLoading?: boolean;
  customError?: string;
  prepare: DepositPrepareFn;
  simulate: DepositSimulateFn;
  send: (preview: DepositPreview) => Promise<Hex>;
  requireOracle?: boolean;
  onAllowToken?: (settings: TokenSettingInput[]) => Promise<Hex>;
  onWatchAsset?: (token: Pick<DepositAssetOption, "address" | "symbol" | "decimals">) => Promise<boolean>;
  onConfirmed?: () => void;
  onRefresh?: () => void;
  onSwitchChain?: () => void;
  /** Optional testnet faucet card rendered inline when the connected wallet needs deposit tokens or gas. */
  faucetSlot?: ReactNode;
  /** Force-show `faucetSlot` inline (for example when a Hedera testnet wallet has low HBAR for gas). */
  forceFaucetSlot?: boolean;
  sectionRef?: RefObject<HTMLElement | null>;
  initialSelection?: string;
  initialAmount?: string;
};

/** Renders the honest review summary when allowing a token in DepositForm, conditional on guarded adapter availability. */
export function AllowTokenReviewSummary({
  symbol,
  vaultName,
  config,
  priceCheckOff,
  hasGuardedAdapter,
}: {
  symbol: string;
  vaultName: string;
  config: ChainConfig;
  priceCheckOff: boolean;
  hasGuardedAdapter: boolean;
}) {
  return (
    <p>
      {priceCheckOff ? (
        <>
          Allow <strong>{symbol}</strong> in vault <strong>{vaultName}</strong> on {config.name} with the Chainlink price check off.{" "}
          {chainlinkOffLine({ guardActive: hasGuardedAdapter, testnet: config.testnet })}
        </>
      ) : (
        <>
          Allow <strong>{symbol}</strong> in vault <strong>{vaultName}</strong> on {config.name} using the default Chainlink price check, so you can deposit and trade it.
        </>
      )}
    </p>
  );
}

/**
 * End-to-end vault deposit form ("Deposit funds · Stock the barn").
 * Shows whitelisted tokens with live wallet balances, a Max button, plain-language disabled
 * reasons, an exact review modal gated on eth_call simulation, and a confirmed done scene.
 */
export function DepositForm({
  config,
  vault,
  vaultName,
  vaultOwner,
  account,
  onChain,
  verified,
  isOwner,
  hasActiveFarmhand = false,
  hasGuardedAdapter = false,
  tokens,
  walletBalancesLoading = false,
  customAddress = "",
  onCustomAddressChange,
  customToken,
  customLoading = false,
  customError,
  prepare,
  simulate,
  send,
  requireOracle,
  onAllowToken,
  onWatchAsset,
  onConfirmed,
  onRefresh,
  onSwitchChain,
  faucetSlot,
  forceFaucetSlot = false,
  sectionRef,
  initialSelection,
  initialAmount = "",
}: DepositFormProps) {
  const fieldId = useId();
  const defaultSelection =
    initialSelection ??
    tokens.find((t) => (t.walletBalance ?? 0n) > 0n)?.address ??
    tokens[0]?.address ??
    "custom";
  const [selection, setSelection] = useState<string>(defaultSelection);
  const [amount, setAmount] = useState(initialAmount);
  const [preparing, setPreparing] = useState(false);
  const [prepError, setPrepError] = useState<string>();
  const [watchingAsset, setWatchingAsset] = useState(false);
  const [watchNotice, setWatchNotice] = useState<{ token: string; text: string }>();
  const [review, setReview] = useState<DepositReviewSubmission>();
  const [allowDialog, setAllowDialog] = useState<AllowTokenPlan | PriceCheckOffAllowTokenPlan>();
  const [deposited, setDeposited] = useState<{
    hash: Hex;
    amountLabel: string;
    assetAddress: Address;
    vaultBalanceBefore?: bigint;
  }>();
  // Latest simulation result for the open review: set by the submit path and by every re-simulation in the dialog.
  const [simulationOk, setSimulationOk] = useState(false);
  const doneRef = useRef<HTMLDivElement>(null);
  const amountId = `${fieldId}-amount`;
  const amountHintId = `${fieldId}-amount-hint`;
  const reasonId = `${fieldId}-reason`;
  const customId = `${fieldId}-custom`;

  const isCustom = selection === "custom";
  const customTrimmed = customAddress.trim();
  const customAddressValid = isAddress(customTrimmed, { strict: false }) && customTrimmed.toLowerCase() !== zeroAddress;
  const selectedToken: DepositAssetOption | undefined = isCustom
    ? customToken ?? undefined
    : tokens.find((t) => t.address.toLowerCase() === selection.toLowerCase()) ?? tokens[0];

  const symbolLabel = selectedToken?.symbol ?? "tokens";
  const walletNeedsTokens = needsDepositTokens(config, tokens, account);
  const percentPresets = buildDepositPercentPresets(selectedToken);
  const showWatchAsset = Boolean(selectedToken && (selectedToken.vaultBalance ?? 0n) === 0n);
  const activeWatchNotice =
    selectedToken && watchNotice?.token.toLowerCase() === selectedToken.address.toLowerCase()
      ? watchNotice.text
      : undefined;
  const nextLinks = nextStepAfter("deposit", vault, { hasActiveFarmhand, canPair: byoChainAvailability(config.id, config.name).canPair });
  const ownerActions = Boolean(account && onChain && verified && isOwner);
  const tokenDepositable = Boolean(selectedToken?.allowed);
  const allowPlan =
    selectedToken && !selectedToken.allowed && onAllowToken
      ? buildAllowTokenCall(config, selectedToken.address, (address) =>
          tokens.some((option) => option.address.toLowerCase() === address.toLowerCase() && option.allowed))
      : undefined;
  const allowPriceCheckOffPlan =
    canOfferOracleOptOut(requireOracle) && selectedToken && !selectedToken.allowed && onAllowToken
      ? buildAllowTokenPriceCheckOffCall(config, selectedToken.address)
      : undefined;

  const validation = validateDepositForm({
    account,
    onChain,
    chainName: config.name,
    verified,
    isOwner,
    vaultOwner,
    token: selectedToken,
    amount,
    preparing,
    customAddressInvalid: isCustom && !customAddressValid,
    customLoading: isCustom && customAddressValid && customLoading,
  });

  const amountInlineError =
    amount.trim() && (validation.code === "invalid-amount" || validation.code === "insufficient-balance" || validation.code === "zero-amount")
      ? validation.reason
      : undefined;

  const runSimulation = useCallback(async () => {
    if (!review) throw new Error("Review the deposit again.");
    try {
      await simulate(review.preview);
      setSimulationOk(true);
    } catch (error) {
      setSimulationOk(false);
      throw error;
    }
  }, [review, simulate]);

  const showDone = Boolean(deposited && !review);
  useEffect(() => {
    // After the review dialog closes on a confirmed deposit, move focus to the done scene that replaced the form.
    if (showDone) doneRef.current?.focus();
  }, [showDone]);

  const handleWatchAsset = async () => {
    if (!selectedToken || !account || !onChain || watchingAsset) return;
    setWatchingAsset(true);
    try {
      let outcome: "added" | "dismissed" | "unavailable";
      if (onWatchAsset) {
        try {
          outcome = (await onWatchAsset(selectedToken)) ? "added" : "dismissed";
        } catch {
          outcome = "unavailable";
        }
      } else {
        const ethereum =
          typeof window !== "undefined"
            ? (window as { ethereum?: Eip1193Requester }).ethereum
            : undefined;
        outcome = await requestWatchAsset(ethereum, selectedToken);
      }
      setWatchNotice({
        token: selectedToken.address,
        text:
          outcome === "added"
            ? `Added ${selectedToken.symbol} to your wallet.`
            : outcome === "dismissed"
              ? `Skipped adding ${selectedToken.symbol}. You can still deposit.`
              : "Your wallet did not accept the token request. You can still deposit.",
      });
    } finally {
      setWatchingAsset(false);
    }
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!validation.canSubmit || !selectedToken) return;
    setPrepError(undefined);
    setPreparing(true);
    try {
      const submission = await submitDepositReview({
        prepare,
        simulate,
        tokenAddress: selectedToken.address,
        amount,
      });
      setSimulationOk(submission.simulation.ok);
      setReview(submission);
    } catch (cause) {
      setPrepError(errorMessage(cause));
    } finally {
      setPreparing(false);
    }
  };

  if (deposited && !review) {
    const refreshedToken = tokens.find((t) => t.address.toLowerCase() === deposited.assetAddress.toLowerCase());
    const balanceFresh =
      refreshedToken?.vaultBalance !== undefined &&
      (deposited.vaultBalanceBefore === undefined || refreshedToken.vaultBalance !== deposited.vaultBalanceBefore);
    const balanceLine = balanceFresh && refreshedToken?.vaultBalance !== undefined
      ? `Updated vault balance: ${amountText(refreshedToken.vaultBalance, refreshedToken)}.`
      : "Updated vault balance: updating…";
    return (
      <section id="deposit-funds" ref={sectionRef} aria-label="Deposit funds">
        <div ref={doneRef} tabIndex={-1} role="group" aria-label="Deposit status">
          <FlowDoneScene
            config={config}
            hash={deposited.hash}
            eyebrow="Deposit confirmed"
            title="Funds deposited!"
            artwork={art.vaultBarnChest}
            summary={
              <p>
                Deposited <strong>{deposited.amountLabel}</strong> into vault <strong>{vaultName}</strong> on {config.name}.{" "}
                {hasActiveFarmhand ? (
                  <strong>Your active Farmhand can trade within its signed limits.</strong>
                ) : (
                  <strong>Next: Hire a Farmhand.</strong>
                )}
              </p>
            }
            details={<p className="small muted">{balanceLine}</p>}
            primary={nextLinks.primary}
            secondary={nextLinks.secondary}
            onAgain={{
              label: "Deposit more",
              onClick: () => {
                setDeposited(undefined);
                setAmount("");
              },
            }}
          />
        </div>
      </section>
    );
  }

  return (
    <section id="deposit-funds" ref={sectionRef} className="barn-stock-card" aria-label="Deposit funds">
      <div className="barn-stock-head">
        <div>
          <span className="barn-kicker">
            <Icon name="sprout" /> DEPOSIT FUNDS
          </span>
          <h2>Deposit tokens into your vault</h2>
          <p className="muted small">
            Send tokens straight from your wallet into your own vault on <strong>{config.name}</strong>. Your agent can only trade inside your limits, and only you can withdraw.
          </p>
        </div>
        <div className="barn-deposit-address">
          <small>Your vault address</small>
          <AddressText config={config} address={vault} />
        </div>
      </div>

      {tokens.length === 0 && (
        <Notice kind="info">
          No tokens are configured for {config.name} yet.{" "}
          <Link className="text-link" href={vaultHref("/permissions", vault)}>
            Set permissions to whitelist tokens
          </Link>
          .
        </Notice>
      )}

      <form className="barn-stock-form" onSubmit={handleSubmit}>
        <div className="barn-stock-tokens" role="group" aria-label="Choose token to deposit">
          {tokens.map((t) => {
            const active = !isCustom && selectedToken?.address.toLowerCase() === t.address.toLowerCase();
            return (
              <button
                key={t.address}
                type="button"
                aria-pressed={active}
                className={`barn-stock-packet ${active ? "is-selected" : ""}`}
                onClick={() => {
                  setSelection(t.address);
                  setAmount("");
                  setPrepError(undefined);
                }}
              >
                <TokenChip symbol={t.symbol} size="sm" />
                <small>
                  In wallet:{" "}
                  {!account
                    ? "Connect wallet"
                    : t.walletBalance !== undefined
                      ? amountText(t.walletBalance, t)
                      : walletBalancesLoading
                        ? "Reading…"
                        : "-"}
                </small>
                <small className="muted">In vault: {t.vaultBalance !== undefined ? amountText(t.vaultBalance, t) : "?"}</small>
              </button>
            );
          })}
          {onCustomAddressChange && (
            <button
              type="button"
              aria-pressed={isCustom}
              className={`barn-stock-packet ${isCustom ? "is-selected" : ""}`}
              onClick={() => {
                setSelection("custom");
                setAmount("");
                setPrepError(undefined);
              }}
            >
              <strong>Other token</strong>
              <small>Whitelisted ERC-20</small>
            </button>
          )}
        </div>

        {(walletNeedsTokens || forceFaucetSlot) && faucetSlot}

        {selectedToken && !selectedToken.allowed && (
          allowPlan || allowPriceCheckOffPlan ? (
            <div className="barn-allow-step" role="region" aria-label={`Allow ${selectedToken.symbol} in your vault`}>
              <div>
                <strong>Step 1 of 2: Allow {selectedToken.symbol} in your vault</strong>
                <p className="small muted">
                  {allowPlan
                    ? `New vaults only accept tokens you allow. Allow ${selectedToken.symbol} with ${config.name}'s default Chainlink price check at ${formatBps(allowPlan.setting.config.maxSpreadBps)} max spread${canOfferOracleOptOut(requireOracle) ? ", or allow it with the price check off." : "."}`
                    : `New vaults only accept tokens you allow. ${selectedToken.symbol} has no Chainlink feed configured on ${config.name}, so you can allow it with the price check off and rely on your slippage limit.`}
                </p>
              </div>
              <div className="actions">
                {allowPlan && (
                  <button
                    type="button"
                    className="game-btn game-btn-gold game-btn-sm"
                    disabled={!ownerActions}
                    onClick={() => setAllowDialog(allowPlan)}
                  >
                    <Icon name="shield" /> Allow {selectedToken.symbol} in your vault
                  </button>
                )}
                {allowPriceCheckOffPlan && (
                  <button
                    type="button"
                    className={allowPlan ? "game-btn game-btn-wood game-btn-sm" : "game-btn game-btn-gold game-btn-sm"}
                    disabled={!ownerActions}
                    onClick={() => setAllowDialog(allowPriceCheckOffPlan)}
                  >
                    Allow with price check off
                  </button>
                )}
                {!onChain && account && onSwitchChain && (
                  <button type="button" className="game-btn game-btn-wood game-btn-sm" onClick={onSwitchChain}>
                    Switch wallet to {config.name}
                  </button>
                )}
              </div>
            </div>
          ) : (
            <p className="small muted barn-whitelist-note">
              {selectedToken.symbol} is not on this vault&apos;s whitelist yet.{" "}
              <Link className="text-link" href={vaultHref("/permissions", vault)}>
                Set permissions to whitelist it
              </Link>{" "}
              before depositing.
            </p>
          )
        )}

        {isCustom && onCustomAddressChange && (
          <div className="stack">
            <label className="field" htmlFor={customId}>
              <span>Whitelisted token contract address</span>
              <input
                id={customId}
                value={customAddress}
                onChange={(e) => {
                  onCustomAddressChange(e.target.value);
                  setPrepError(undefined);
                }}
                disabled={preparing}
                placeholder="0x…"
              />
            </label>
            {customError && <Notice kind="danger">{customError}</Notice>}
            {customToken && !customToken.allowed && (
              <Notice kind="warning">
                <strong>{customToken.symbol} is not on this vault&apos;s whitelist.</strong> Whitelist it under Permissions before depositing.
              </Notice>
            )}
          </div>
        )}

        {showWatchAsset && selectedToken && (
          <div className="barn-allow-step" role="region" aria-label={`Add ${selectedToken.symbol} to your wallet`}>
            <div>
              <strong>Optional before your first deposit</strong>
              <p className="small muted">
                Add {selectedToken.symbol} to your wallet so it shows the token name and amount instead of Unknown when you confirm.
              </p>
              {activeWatchNotice && <p className="small">{activeWatchNotice}</p>}
            </div>
            <button
              type="button"
              className="game-btn game-btn-wood game-btn-sm"
              disabled={!account || !onChain || watchingAsset}
              onClick={() => void handleWatchAsset()}
            >
              <Icon name="wallet" /> {watchingAsset ? "Opening your wallet…" : `Add ${selectedToken.symbol} to your wallet`}
            </button>
          </div>
        )}

        <div className="barn-stock-amount-row">
          <div className="field flow-amount-field">
            <label htmlFor={amountId}>Amount in {symbolLabel}</label>
            <div className="flow-input-unit">
              <input
                id={amountId}
                {...fieldErrorProps(`${amountId}-error`, amountInlineError)}
                aria-describedby={amountInlineError ? `${amountId}-error ${amountHintId}` : amountHintId}
                autoComplete="off"
                inputMode="decimal"
                value={amount}
                placeholder="0.00"
                disabled={preparing}
                onChange={(e) => {
                  setAmount(e.target.value);
                  setPrepError(undefined);
                }}
              />
            </div>
            <FieldError id={`${amountId}-error`} message={amountInlineError} />
            <small id={amountHintId} className="muted">
              {selectedToken
                ? !account
                  ? "Connect your wallet to see your available balance."
                  : selectedToken.walletBalance !== undefined
                    ? `Wallet balance: ${amountText(selectedToken.walletBalance, selectedToken)}`
                    : walletBalancesLoading || customLoading
                      ? "Reading wallet balance…"
                      : "Wallet balance unavailable."
                : "Select a token above."}
            </small>
          </div>

          {selectedToken && tokenDepositable && (
            <div className="barn-stock-presets" aria-label="Quick deposit amounts">
              {percentPresets.map((preset) => {
                const disabled = preparing || !preset.inputValue;
                const ariaLabel =
                  preset.id === "100"
                    ? preset.inputValue
                      ? `Use your full wallet balance, ${preset.inputValue} ${symbolLabel}`
                      : "Use your full wallet balance"
                    : preset.inputValue
                      ? `Fill ${preset.label} of your wallet balance, ${preset.inputValue} ${symbolLabel}`
                      : `${preset.label} unavailable: no wallet balance`;
                return (
                  <button
                    key={preset.id}
                    type="button"
                    className="game-btn game-btn-wood game-btn-sm"
                    disabled={disabled}
                    title={preset.inputValue ? `${preset.inputValue} ${symbolLabel}` : `No ${symbolLabel} balance available`}
                    aria-label={ariaLabel}
                    onClick={() => {
                      if (preset.inputValue) {
                        setAmount(preset.inputValue);
                        setPrepError(undefined);
                      }
                    }}
                  >
                    {preset.label}
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {prepError && <Notice kind="danger">{prepError}</Notice>}

        <div className="flow-form-submit">
          <div className="barn-deposit-reason">
            <p
              id={reasonId}
              className={!validation.canSubmit ? "barn-disabled-reason" : undefined}
              role="status"
              aria-live="polite"
              aria-atomic="true"
            >
              <Icon name={validation.canSubmit ? "eye" : "alert"} />{" "}
              {validation.canSubmit
                ? "Next: review the exact transfer details and simulation before signing."
                : validation.reason}
            </p>
            {validation.code === "wrong-chain" && onSwitchChain && (
              <button type="button" className="game-btn game-btn-wood game-btn-sm" onClick={onSwitchChain}>
                Switch wallet to {config.name}
              </button>
            )}
          </div>
          <button
            type="submit"
            className="game-btn game-btn-gold barn-deposit-submit"
            disabled={!validation.canSubmit}
            aria-describedby={reasonId}
          >
            <Icon name="sprout" /> {preparing ? "Checking deposit…" : "Deposit"}
          </button>
        </div>
      </form>

      {review && (() => {
        const decodedCall = decodeDepositCall(review.preview);
        const callMatchesVault = Boolean(decodedCall?.matchesReview && decodedCall.recipient.toLowerCase() === vault.toLowerCase());
        return (
        <OwnerTxDialog
          title="Review deposit"
          receiptTitle="Deposit into your vault"
          artwork={art.vaultBarnChest}
          reviewSummary={
            <p>
              Deposit <strong>{amountText(review.preview.amount, review.preview.asset)}</strong> from your wallet into vault{" "}
              <strong>{vaultName}</strong> on {config.name}.
            </p>
          }
          rows={depositReviewRows(review, vault)}
          config={config}
          account={review.preview.account}
          vault={vault}
          tokens={review.preview.asset.kind === "erc20" ? [{ ...review.preview.asset }] : undefined}
          to={review.preview.to}
          data={review.preview.data}
          value={review.preview.value}
          canSign={ownerActions}
          signReady={callMatchesVault}
          simulate={runSimulation}
          initialSimulation={review.simulation}
          send={() => sendReviewedDeposit({ preview: review.preview, simulationOk: simulationOk && callMatchesVault }, send)}
          onClose={() => setReview(undefined)}
          onCheckAgain={() => onRefresh?.()}
          unconfirmedFallback={nextLinks.secondary}
          onSubmitted={(outcome) => {
            setAmount("");
            if (outcome.kind === "confirmed") {
              const assetAddress = review.preview.asset.kind === "erc20" ? review.preview.asset.address : review.preview.to;
              const prevBalance = tokens.find((t) => t.address.toLowerCase() === assetAddress.toLowerCase())?.vaultBalance;
              setDeposited({
                hash: outcome.hash,
                amountLabel: amountText(review.preview.amount, review.preview.asset),
                assetAddress,
                vaultBalanceBefore: prevBalance,
              });
              onConfirmed?.();
            }
          }}
          renderConfirmed={(outcome) => {
            const amountLabel = amountText(review.preview.amount, review.preview.asset);
            return (
              <FlowDoneScene
                config={config}
                hash={outcome.hash}
                eyebrow="Deposit confirmed"
                title="Funds deposited!"
                artwork={art.vaultBarnChest}
                summary={
                  <p>
                    Deposited <strong>{amountLabel}</strong> into vault <strong>{vaultName}</strong> on {config.name}.{" "}
                    {hasActiveFarmhand ? (
                      <strong>Your active Farmhand can trade within its signed limits.</strong>
                    ) : (
                      <strong>Next: Hire a Farmhand.</strong>
                    )}
                  </p>
                }
                details={
                  <p className="small muted">
                    {hasActiveFarmhand
                      ? "Only you can withdraw these funds. Your vault keeps enforcing every limit on-chain."
                      : "Only you can withdraw these funds. Next, add an agent and sign its limits."}
                  </p>
                }
                primary={nextLinks.primary}
                secondary={nextLinks.secondary}
                onNavigate={() => setReview(undefined)}
                onAgain={{
                  label: "Deposit more",
                  onClick: () => {
                    setReview(undefined);
                    setDeposited(undefined);
                  },
                }}
              />
            );
          }}
          keepOpenWhileBusy
        />
        );
      })()}

      {allowDialog && onAllowToken && (canOfferOracleOptOut(requireOracle) || !allowDialog.setting.config.oracleCheckDisabled) && (() => {
        const companionSettings = allowDialog.companions.map((companion) => companion.setting);
        const decodedAllow = decodeAllowTokenCall(allowDialog.data, allowDialog.setting, companionSettings);
        const allowMatches = Boolean(decodedAllow?.matchesReview);
        const allowSymbols = [allowDialog.token.symbol, ...allowDialog.companions.map((companion) => companion.token.symbol)].join(" and ");
        const priceCheckOff = allowDialog.setting.config.oracleCheckDisabled;
        const configuredFeedDesc = allowDialog.token.feed?.description;
        return (
          <OwnerTxDialog
            title={`Allow ${allowSymbols} in your vault`}
            receiptTitle={`Allow ${allowSymbols}`}
            artwork={art.priceGuardScale}
            reviewSummary={
              <AllowTokenReviewSummary
                symbol={allowDialog.token.symbol}
                vaultName={vaultName}
                config={config}
                priceCheckOff={priceCheckOff}
                hasGuardedAdapter={hasGuardedAdapter}
              />
            }
            rows={[
              ["Vault", <span key="v" className="mono break">{vault}</span>],
              ["Action", "Allow token"],
              [
                "Token",
                decodedAllow ? (
                  <span key="t" className="mono break">{`${allowDialog.token.symbol} · ${decodedAllow.token}`}</span>
                ) : (
                  "Could not decode calldata."
                ),
              ],
              ["Allowed", decodedAllow ? (decodedAllow.config.allowed ? "Yes" : "No") : "-"],
              [
                "Price check",
                decodedAllow ? (
                  <span key="f" className="mono break">
                    {decodedAllow.config.oracleCheckDisabled
                      ? configuredFeedDesc
                        ? `Off · valuation feed ${configuredFeedDesc} · ${decodedAllow.config.feed}`
                        : "Off · no Chainlink feed"
                      : `On · ${configuredFeedDesc ?? "Chainlink USD feed"} · ${decodedAllow.config.feed}`}
                  </span>
                ) : (
                  "-"
                ),
              ],
              ["Max spread", decodedAllow ? (decodedAllow.config.oracleCheckDisabled ? "Not used · check off" : formatBps(decodedAllow.config.maxSpreadBps)) : "-"],
              ["Max feed age", decodedAllow ? (decodedAllow.config.oracleCheckDisabled ? "Not used · check off" : formatDuration(decodedAllow.config.maxStaleness)) : "-"],
              ...(allowDialog.companions.length
                ? ([[
                    "Also allows",
                    <span key="c" className="mono break">
                      {(decodedAllow?.companions ?? []).map((entry, index) =>
                        `${allowDialog.companions[index]?.token.symbol ?? "Unknown"} · ${entry.token} · price check ${entry.config.oracleCheckDisabled ? "off" : "on"} · ${formatBps(entry.config.maxSpreadBps)} · ${formatDuration(entry.config.maxStaleness)}`,
                      ).join("; ") || "Could not decode calldata."}
                    </span>,
                  ]] as [string, React.ReactNode][])
                : []),
              [
                "Calldata check",
                allowMatches
                  ? priceCheckOff
                    ? `Allows exactly ${allowSymbols} with the Chainlink price check off.`
                    : `Allows exactly ${allowSymbols} with the Chainlink price check above.`
                  : "Mismatch: do not sign. Close and review again.",
              ],
              ["Funds transferred", "None"],
            ]}
            config={config}
            account={account}
            vault={vault}
            to={vault}
            data={allowDialog.data}
            canSign={ownerActions}
            signReady={allowMatches}
            send={() => onAllowToken(allowDialog.settings)}
            onClose={() => setAllowDialog(undefined)}
            onCheckAgain={() => onRefresh?.()}
            unconfirmedFallback={{ label: "Back to your vault", href: `${vaultHref("/vault", vault)}#deposit-funds` }}
            onSubmitted={(outcome) => {
              if (outcome.kind === "confirmed") onRefresh?.();
            }}
            renderConfirmed={(outcome) => (
              <FlowDoneScene
                config={config}
                hash={outcome.hash}
                eyebrow="Token allowed on-chain"
                title={`${allowDialog.token.symbol} is ready to deposit!`}
                artwork={art.vaultBarnChest}
                summary={
                  <p>
                    Allowed <strong>{allowDialog.token.symbol}</strong> in vault <strong>{vaultName}</strong>{" "}
                    {priceCheckOff ? "with the Chainlink price check off" : "with Chainlink price check on"}. Close this card to enter your deposit amount.
                  </p>
                }
                primary={{ label: `Deposit ${allowDialog.token.symbol}`, href: `${vaultHref("/vault", vault)}#deposit-funds` }}
                secondary={{ label: "Hire a Farmhand", href: vaultHref("/permissions", vault) }}
                onNavigate={() => setAllowDialog(undefined)}
              />
            )}
            keepOpenWhileBusy
          />
        );
      })()}
    </section>
  );
}

/** Fine-print receipt rows for the review: the recipient and raw amount are read back from the exact calldata bytes. */
function depositReviewRows(review: DepositReviewSubmission, vault: Address): [string, ReactNode][] {
  const { preview } = review;
  const decoded = decodeDepositCall(preview);
  const recipientIsVault = decoded !== undefined && decoded.recipient.toLowerCase() === vault.toLowerCase();
  return [
    ["Vault recipient", <span key="vault" className="mono break">{preview.vault}</span>],
    [
      "Token contract",
      preview.asset.kind === "erc20" ? (
        <span key="tok" className="mono break">{`${preview.asset.symbol} · ${preview.asset.address}`}</span>
      ) : (
        preview.asset.symbol
      ),
    ],
    ["Amount", amountText(preview.amount, preview.asset)],
    ["Raw amount", <span key="raw" className="mono break">{preview.amount.toString()}</span>],
    [
      "What your wallet shows",
      `Transaction request to ${shortAddress(preview.to)} sending ${amountText(preview.amount, preview.asset)} to vault ${shortAddress(preview.vault)}`,
    ],
    [
      "Calldata",
      decoded ? (
        <span key="call" className="mono break">
          transfer · to {decoded.recipient} · raw {decoded.rawAmount.toString()}
        </span>
      ) : (
        "Could not decode the calldata."
      ),
    ],
    [
      "Calldata check",
      decoded?.matchesReview && recipientIsVault
        ? "Pays exactly this vault the exact raw amount above."
        : "Mismatch: do not sign. Close and review again.",
    ],
  ];
}
