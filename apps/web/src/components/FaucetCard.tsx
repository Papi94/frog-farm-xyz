"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useId, useMemo, useState, type FormEvent, type ReactNode } from "react";
import { zeroAddress, type Address, type PublicClient } from "viem";
import { useConfig, usePublicClient, useSwitchChain } from "wagmi";
import { getConnection, sendTransaction } from "wagmi/actions";
import { erc20Abi } from "@/abi";
import { art } from "@/art/manifest";
import { useFarm } from "@/components/FarmContext";
import { Icon } from "@/components/icons";
import { SpotArt } from "@/components/SpotArt";
import { TurnstileWidget } from "@/components/TurnstileWidget";
import { explorerUrl, FieldError, fieldErrorProps, Notice, Status } from "@/components/ui";
import type { ChainConfig } from "@/config/chains";
import type { SupportedChainId } from "@/config/wagmi";
import {
  BASE_SEPOLIA_GAS_FAUCET_URL,
  dripConfig,
  fetchDripStatus,
  formatDripAmountLabel,
  formatDripOffer,
  formatNativeBalance,
  needsVaultCreationFunds,
  parseRecipientAddress,
  requestDrip,
  type DripConfig,
  type DripResult,
  type DripStatus,
} from "@/lib/drip";
import { errorMessage } from "@/lib/errors";
import {
  buildFaucetClaim,
  faucetAddress,
  faucetErrorMessage,
  formatPayout,
  readFaucetStatus,
  type FaucetPayout,
  type FaucetStatus,
} from "@/lib/faucet";
import { formatDuration, formatTokenAmount, shortAddress } from "@/lib/format";
import { useTx, useWalletTokenBalances } from "@/lib/hooks";
import type { TxState } from "@/lib/tx";

const UTC_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;
const BASE_SEPOLIA_CHAIN_ID = 84532;

function isWalletRejection(error: unknown): boolean {
  const message = errorMessage(error).toLowerCase();
  return (
    message.includes("user rejected") ||
    message.includes("user denied") ||
    message.includes("rejected the request") ||
    message.includes("cancelled") ||
    message.includes("canceled")
  );
}

/** Human-readable explorer name for tx links (HashScan on Hedera, BaseScan on Base). */
export function explorerLabel(config: ChainConfig): string {
  const raw = config.chain.blockExplorers?.default.name?.trim();
  if (!raw) return "explorer";
  const lower = raw.toLowerCase();
  if (lower === "hashscan") return "HashScan";
  if (lower === "basescan") return "BaseScan";
  return raw;
}

/** Formats one contract payout via `formatPayout` with thousands grouping for readability. */
export function formatPayoutLabel(payout: FaucetPayout): string {
  const raw = formatPayout(payout);
  const space = raw.indexOf(" ");
  if (space === -1) return raw;
  const numeric = raw.slice(0, space);
  const suffix = raw.slice(space + 1);
  if (!/^\d+(?:\.\d+)?$/.test(numeric)) return raw;
  const [whole, frac] = numeric.split(".");
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return frac ? `${grouped}.${frac} ${suffix}` : `${grouped} ${suffix}`;
}

/** Builds the plain offer copy purely from on-chain payout amounts and cooldown duration. */
export function formatFaucetOffer(payouts: readonly FaucetPayout[], cooldownSeconds: bigint): string {
  const active = payouts.filter((p) => p.amount > 0n).map(formatPayoutLabel);
  const amountList =
    active.length === 0
      ? "test tokens"
      : active.length === 1
        ? active[0]
        : active.length === 2
          ? `${active[0]} and ${active[1]}`
          : `${active.slice(0, -1).join(", ")}, and ${active[active.length - 1]}`;
  const cadence =
    cooldownSeconds === 86_400n
      ? "Once a day."
      : `Once every ${formatDuration(cooldownSeconds)}.`;
  return `Get ${amountList} to try Frog Farm. ${cadence}`;
}

/** Formats unix seconds into a plain UTC time string without parentheses or dashes. */
export function formatCooldownTime(unixSeconds: bigint): string {
  const ms = Number(unixSeconds) * 1000;
  if (!Number.isFinite(ms)) return "later";
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return "later";
  const month = UTC_MONTHS[d.getUTCMonth()];
  const day = d.getUTCDate();
  const year = d.getUTCFullYear();
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mm = String(d.getUTCMinutes()).padStart(2, "0");
  return `${month} ${day}, ${year} · ${hh}:${mm} UTC`;
}

/**
 * Reads faucet status from the contract and fills in on-chain ERC-20 symbol and decimals for any payout
 * token not yet listed in chain config, so newly deployed testnet faucets work without copy changes.
 */
export async function readEnrichedFaucetStatus(
  client: Pick<PublicClient, "readContract">,
  config: ChainConfig,
  account: Address | undefined,
): Promise<FaucetStatus> {
  const base = await readFaucetStatus(client, config, account ?? zeroAddress);
  const enriched = await Promise.all(
    base.payouts.map(async (payout): Promise<FaucetPayout> => {
      if (payout.info || payout.amount === 0n) return payout;
      try {
        const [symbol, decimals] = await Promise.all([
          client.readContract({ abi: erc20Abi, address: payout.token, functionName: "symbol" }),
          client.readContract({ abi: erc20Abi, address: payout.token, functionName: "decimals" }),
        ]);
        const cleanSymbol = symbol.trim().slice(0, 24);
        if (!cleanSymbol) return payout;
        return {
          ...payout,
          info: {
            address: payout.token,
            symbol: cleanSymbol,
            name: cleanSymbol,
            decimals,
            kind: "test",
          },
        };
      } catch {
        return payout;
      }
    }),
  );
  const payouts: readonly [FaucetPayout, FaucetPayout] = [enriched[0], enriched[1]];
  if (base.state.status === "empty") {
    const emptyToken = base.state.payout.token.toLowerCase();
    const emptyPayout = payouts.find((p) => p.token.toLowerCase() === emptyToken) ?? base.state.payout;
    return { ...base, payouts, state: { status: "empty", payout: emptyPayout } };
  }
  return { ...base, payouts };
}

function formatWalletSummary(
  config: ChainConfig,
  nativeBalance: bigint | undefined,
  tokenBalances: Readonly<Record<string, bigint | undefined>> | undefined,
): string | undefined {
  const parts: string[] = [];
  if (nativeBalance !== undefined) {
    parts.push(formatNativeBalance(nativeBalance, config));
  }
  if (tokenBalances) {
    for (const token of config.tokens) {
      const bal = tokenBalances[token.address.toLowerCase()];
      if (bal !== undefined) {
        parts.push(formatTokenAmount(bal, token.decimals, token.symbol));
      }
    }
  }
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

// ---------------------------------------------------------------------------------------------------------------------
// Primary Drip API mode (address input, no wallet connection or signature required, Cloudflare Turnstile)
// ---------------------------------------------------------------------------------------------------------------------

export interface DripCardViewProps {
  config: ChainConfig;
  /** Current text in the recipient address field. Connected wallet only prefills this; wallet connection is not required. */
  addressInput: string;
  onAddressChange: (value: string) => void;
  /** Optional connected wallet address, used only to offer a quick "Use connected wallet" fill button. */
  connectedAccount?: Address;
  onUseConnectedWallet?: () => void;
  status?: DripStatus;
  loading?: boolean;
  readError?: string;
  submitting?: boolean;
  result?: DripResult;
  submitError?: string;
  /** True when Turnstile is active and the user must complete the widget before submitting. */
  requiresTurnstile?: boolean;
  turnstileReady?: boolean;
  turnstileSlot?: ReactNode;
  /** Live recipient wallet balances summary shown after funds arrive. */
  walletBalanceSummary?: string;
  /** Optional contextual lead, e.g. low HBAR notice in the create-vault flow. */
  contextNote?: string;
  onRequestDrip: () => void;
  onRetry?: () => void;
  variant?: "card" | "inline";
}

/**
 * Primary testnet funding card for chains with a configured drip API.
 * Type or paste any 0x wallet address (no wallet connection or signature needed) and press "Send test funds".
 * Client-side validation is checksum-tolerant; the drip server is the authority.
 * Renders nothing unless `dripConfig(config)` is active (never on mainnets).
 */
export function DripCardView({
  config,
  addressInput,
  onAddressChange,
  connectedAccount,
  onUseConnectedWallet,
  status,
  loading = false,
  readError,
  submitting = false,
  result,
  submitError,
  requiresTurnstile = false,
  turnstileReady = false,
  turnstileSlot,
  walletBalanceSummary,
  contextNote,
  onRequestDrip,
  onRetry,
  variant = "card",
}: DripCardViewProps) {
  const inputId = useId();
  const errorId = useId();

  if (!dripConfig(config)) return null;

  const parsed = parseRecipientAddress(addressInput);
  const effectiveStatus =
    result?.status === "paused"
      ? "paused"
      : result?.status === "cooldown"
        ? "cooldown"
        : status?.status;
  const nextEligibleAt = result?.nextEligibleAt ?? status?.nextEligibleAt;
  const dailyCooldown = (status?.cooldownSeconds ?? 86_400n) === 86_400n;
  const cooldownLabel = dailyCooldown ? "Claimed today" : "Limit reached";
  const explorerName = explorerLabel(config);
  const receivedFunds = result?.status === "sent" || result?.status === "partial";
  const onCooldown = parsed.valid && effectiveStatus === "cooldown";

  const badge: { label: string; kind: "success" | "info" | "warning" | "neutral" } = submitting
    ? { label: "Sending", kind: "info" }
    : result?.status === "sent"
      ? { label: "Sent", kind: "success" }
      : result?.status === "partial"
        ? { label: "Partially sent", kind: "warning" }
        : effectiveStatus === "paused"
          ? { label: "Paused", kind: "neutral" }
          : onCooldown
            ? { label: cooldownLabel, kind: "info" }
            : loading && !status
              ? { label: "Checking…", kind: "neutral" }
              : effectiveStatus === "eligible" || !status
                ? { label: "Ready", kind: "success" }
                : { label: "Testnet", kind: "info" };

  const offerLine =
    status && status.amounts.length > 0
      ? formatDripOffer(status.amounts, status.cooldownSeconds)
      : `Send test funds to any ${config.name} wallet address. No wallet connection or signature needed.`;

  const cooldownLine = nextEligibleAt
    ? `Come back after ${formatCooldownTime(nextEligibleAt)}.`
    : "This address already received test funds recently.";

  const pausedLine =
    result?.status === "paused" && result.message
      ? result.message
      : status?.status === "paused" && status.message
        ? status.message
        : "The test funds drip is paused right now. Try again later.";

  const canSubmit = Boolean(
    parsed.valid &&
      !loading &&
      effectiveStatus !== "paused" &&
      !onCooldown &&
      !submitting &&
      !receivedFunds &&
      (!requiresTurnstile || turnstileReady),
  );

  const buttonLabel = submitting
    ? "Sending test funds…"
    : result?.status === "sent"
      ? "Test funds sent"
      : result?.status === "partial"
        ? "Partially sent"
        : effectiveStatus === "paused"
          ? "Drip paused"
          : onCooldown
            ? cooldownLabel
            : "Send test funds";

  const addressError = !parsed.valid && !parsed.empty ? parsed.error : undefined;

  const disabledReason =
    effectiveStatus === "paused" || onCooldown || receivedFunds
      ? undefined
      : !parsed.valid
        ? parsed.empty
          ? "Enter a 0x wallet address to receive test funds."
          : undefined
        : loading && !status
          ? "Checking eligibility for this address…"
          : requiresTurnstile && !turnstileReady
            ? "Complete the quick check below to send test funds."
            : undefined;

  const showPrefillButton = Boolean(
    connectedAccount &&
      onUseConnectedWallet &&
      addressInput.trim().toLowerCase() !== connectedAccount.toLowerCase(),
  );

  const dataState = submitting
    ? "submitting"
    : result?.status === "sent"
      ? "sent"
      : result?.status === "partial"
        ? "partial"
        : effectiveStatus === "paused"
          ? "paused"
          : onCooldown
            ? "cooldown"
            : !parsed.valid
              ? parsed.empty
                ? "needs-address"
                : "invalid-address"
              : effectiveStatus ?? (loading ? "loading" : readError ? "error" : "idle");

  const rootClass = variant === "inline" ? "barn-allow-step faucet-card faucet-card--inline" : "barn-hero-card faucet-card";
  const failureMessage =
    submitError ?? (result?.status === "failed" ? result.message ?? "Could not send test funds right now." : undefined);

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (canSubmit) onRequestDrip();
  };

  return (
    <section className={rootClass} data-faucet-mode="drip" data-faucet-state={dataState} aria-label="Get test funds">
      <div className="faucet-card-main">
        <SpotArt asset={art.seedSatchel} className="faucet-card-art" />
        <div className="faucet-card-copy">
          <div className="faucet-card-head">
            <h3>Get test funds</h3>
            <Status label={badge.label} kind={badge.kind} />
          </div>

          {contextNote && (
            <p className="small">
              <strong>{contextNote}</strong>
            </p>
          )}

          {loading && !status ? (
            <p className="small muted">Checking test funds drip on {config.name}…</p>
          ) : readError && !status ? (
            <p className="small muted">Could not reach the test funds drip right now.</p>
          ) : effectiveStatus === "paused" ? (
            <p className="small">{pausedLine}</p>
          ) : onCooldown ? (
            <>
              <p className="small">
                <strong>{cooldownLine}</strong>
              </p>
              <p className="small muted">{offerLine}</p>
            </>
          ) : (
            <p className="small">{offerLine}</p>
          )}
        </div>
      </div>

      <form className="faucet-address-form" onSubmit={handleSubmit} noValidate>
        <div className="faucet-address-label-row">
          <label htmlFor={inputId} className="small">
            <strong>Wallet address</strong>
          </label>
          {showPrefillButton && (
            <button
              type="button"
              className="text-link small faucet-prefill-btn"
              onClick={onUseConnectedWallet}
            >
              Use connected wallet
            </button>
          )}
        </div>
        <div className="faucet-address-row">
          <input
            id={inputId}
            type="text"
            className="mono faucet-address-input"
            placeholder="0x…"
            autoComplete="off"
            spellCheck={false}
            value={addressInput}
            onChange={(event) => onAddressChange(event.target.value)}
            disabled={submitting}
            {...fieldErrorProps(errorId, addressError)}
          />
          {readError && !status && onRetry ? (
            <button type="button" className="game-btn game-btn-wood game-btn-sm" onClick={onRetry}>
              Try again
            </button>
          ) : (
            <button
              type="submit"
              className="game-btn game-btn-gold game-btn-sm"
              disabled={!canSubmit}
            >
              <Icon name="sprout" /> {buttonLabel}
            </button>
          )}
        </div>
        {addressError && <FieldError id={errorId} message={addressError} />}
        {!addressError && !submitting && !canSubmit && disabledReason && (
          <small className="barn-disabled-reason">{disabledReason}</small>
        )}
      </form>

      {turnstileSlot}

      {(result?.status === "sent" || result?.status === "partial") && (
        <Notice kind={result.status === "sent" ? "success" : "warning"}>
          <div className="faucet-result-body">
            <strong>
              {result.status === "sent"
                ? "Test funds sent."
                : "Some test funds arrived, and one or more transfers did not finish."}
            </strong>
            {result.transfers.length > 0 && (
              <ul className="faucet-transfer-list">
                {result.transfers.map((transfer, index) => {
                  const txUrl = transfer.txHash ? explorerUrl(config, "tx", transfer.txHash) : undefined;
                  return (
                    <li key={`${transfer.symbol}-${index}`} className="faucet-transfer-item">
                      <span>
                        <strong>{formatDripAmountLabel(transfer)}</strong>{" "}
                        {transfer.status === "sent"
                          ? "arrived"
                          : transfer.status === "skipped"
                            ? "skipped"
                            : "did not arrive"}
                        {transfer.status === "failed" && transfer.error ? ` · ${transfer.error}` : ""}
                      </span>
                      {txUrl ? (
                        <a className="text-link" href={txUrl} target="_blank" rel="noopener noreferrer">
                          View on {explorerName} <Icon name="external" />
                        </a>
                      ) : transfer.txHash ? (
                        <span className="mono">{shortAddress(transfer.txHash)}</span>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            )}
            {walletBalanceSummary && (
              <p className="small muted faucet-balance-line">Wallet balance now: {walletBalanceSummary}</p>
            )}
          </div>
        </Notice>
      )}

      {failureMessage && <Notice kind="danger">{failureMessage}</Notice>}
    </section>
  );
}

function DripCardSession({
  config,
  drip,
  account,
  variant,
  contextNote,
  onClaimed,
}: {
  config: ChainConfig;
  drip: DripConfig;
  account?: Address;
  variant: "card" | "inline";
  contextNote?: string;
  onClaimed?: () => void;
}) {
  const client = usePublicClient({ chainId: config.id });
  const queryClient = useQueryClient();
  const [customAddress, setCustomAddress] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [result, setResult] = useState<{ recipient: Address; outcome: DripResult }>();
  const [submitError, setSubmitError] = useState<string>();
  const [turnstileToken, setTurnstileToken] = useState<string>();
  const [turnstileResetNonce, setTurnstileResetNonce] = useState(0);

  const addressInput = customAddress ?? account ?? "";
  const parsed = parseRecipientAddress(addressInput);
  const recipientAddress = parsed.valid ? parsed.address : undefined;

  const activeResult =
    result && recipientAddress && result.recipient.toLowerCase() === recipientAddress.toLowerCase()
      ? result.outcome
      : undefined;

  const statusQuery = useQuery<DripStatus>({
    queryKey: ["dripStatus", config.id, drip.url, recipientAddress?.toLowerCase() ?? "anonymous"],
    queryFn: ({ signal }) => fetchDripStatus(config, recipientAddress, { signal }),
  });

  const tokenAddresses = useMemo(() => config.tokens.map((t) => t.address), [config.tokens]);
  const receivedFunds = activeResult?.status === "sent" || activeResult?.status === "partial";
  const walletBalances = useWalletTokenBalances(config, receivedFunds ? recipientAddress : undefined, tokenAddresses);
  const nativeBalanceQuery = useQuery<bigint>({
    queryKey: ["dripNativeBalance", config.id, recipientAddress?.toLowerCase()],
    enabled: Boolean(client && recipientAddress && receivedFunds),
    queryFn: () => client!.getBalance({ address: recipientAddress! }),
  });

  const effectiveSiteKey = drip.turnstileSiteKey ?? statusQuery.data?.turnstileSiteKey;
  const effectiveStatus =
    activeResult?.status === "paused"
      ? "paused"
      : activeResult?.status === "cooldown"
        ? "cooldown"
        : statusQuery.data?.status;
  const onCooldown = Boolean(recipientAddress && effectiveStatus === "cooldown");
  const showTurnstile = Boolean(effectiveSiteKey && effectiveStatus !== "paused" && !onCooldown && !receivedFunds);

  const handleAddressChange = useCallback((next: string) => {
    setCustomAddress(next);
    setSubmitError(undefined);
  }, []);

  const handleUseConnectedWallet = useCallback(() => {
    setCustomAddress(null);
    setSubmitError(undefined);
  }, []);

  const handleRequestDrip = useCallback(async () => {
    if (!recipientAddress || submitting) return;
    if (effectiveSiteKey && !turnstileToken) return;
    setSubmitting(true);
    setSubmitError(undefined);
    setResult(undefined);
    try {
      const outcome = await requestDrip(config, {
        address: recipientAddress,
        turnstileToken: turnstileToken ?? "",
      });
      setResult({ recipient: recipientAddress, outcome });
      if (outcome.status === "sent" || outcome.status === "partial") {
        void queryClient.invalidateQueries();
        await Promise.all([
          statusQuery.refetch(),
          nativeBalanceQuery.refetch(),
          walletBalances.refetch(),
        ]);
        onClaimed?.();
      } else if (outcome.status === "cooldown" || outcome.status === "paused") {
        await statusQuery.refetch();
      }
    } catch (err) {
      setSubmitError(errorMessage(err));
    } finally {
      setSubmitting(false);
      setTurnstileToken(undefined);
      setTurnstileResetNonce((n) => n + 1);
    }
  }, [
    recipientAddress,
    submitting,
    effectiveSiteKey,
    turnstileToken,
    config,
    queryClient,
    statusQuery,
    nativeBalanceQuery,
    walletBalances,
    onClaimed,
  ]);

  const walletBalanceSummary = receivedFunds
    ? formatWalletSummary(config, nativeBalanceQuery.data, walletBalances.data)
    : undefined;

  return (
    <DripCardView
      config={config}
      addressInput={addressInput}
      onAddressChange={handleAddressChange}
      connectedAccount={account}
      onUseConnectedWallet={handleUseConnectedWallet}
      status={statusQuery.data}
      loading={statusQuery.isLoading}
      readError={statusQuery.error ? errorMessage(statusQuery.error) : undefined}
      submitting={submitting}
      result={activeResult}
      submitError={submitError}
      requiresTurnstile={Boolean(effectiveSiteKey)}
      turnstileReady={Boolean(turnstileToken)}
      turnstileSlot={
        showTurnstile && effectiveSiteKey ? (
          <TurnstileWidget
            siteKey={effectiveSiteKey}
            resetNonce={turnstileResetNonce}
            onToken={setTurnstileToken}
          />
        ) : undefined
      }
      walletBalanceSummary={walletBalanceSummary}
      contextNote={contextNote}
      onRequestDrip={() => void handleRequestDrip()}
      onRetry={() => void statusQuery.refetch()}
      variant={variant}
    />
  );
}

// ---------------------------------------------------------------------------------------------------------------------
// Secondary on-chain TestnetFaucet fallback (only on chains where no drip exists)
// ---------------------------------------------------------------------------------------------------------------------

export interface FaucetCardViewProps {
  config: ChainConfig;
  account?: Address;
  onChain: boolean;
  status?: FaucetStatus;
  loading?: boolean;
  readError?: string;
  txState: TxState;
  claimError?: string;
  cancelled?: boolean;
  onClaim: () => void;
  onSwitchChain?: () => void;
  onRetry?: () => void;
  /** "card" for Home and Vault deposit area; "inline" inside DepositForm when wallet needs test tokens. */
  variant?: "card" | "inline";
}

/**
 * Secondary contract-claim fallback card rendered only on testnet chains without a drip API.
 * Framed clearly as "Already have gas? Claim test tokens directly from the faucet contract."
 * Renders nothing on mainnets or chains without a configured faucet contract.
 */
export function FaucetCardView({
  config,
  account,
  onChain,
  status,
  loading = false,
  readError,
  txState,
  claimError,
  cancelled = false,
  onClaim,
  onSwitchChain,
  onRetry,
  variant = "card",
}: FaucetCardViewProps) {
  if (!faucetAddress(config)) return null;

  const state = status?.state;
  const busy = txState.status === "signing" || txState.status === "pending";
  const pendingHash = txState.status === "pending" ? txState.hash : undefined;
  const confirmedHash = txState.status === "confirmed" ? txState.hash : undefined;
  const unconfirmedHash = txState.status === "unconfirmed" ? txState.hash : undefined;
  const failedHash = txState.status === "failed" ? txState.hash : undefined;

  const wrongChain = Boolean(account && !onChain);
  const blockedByContract =
    state?.status === "paused" ||
    state?.status === "empty" ||
    Boolean(account && state?.status === "cooldown");
  const dailyCooldown = status ? status.cooldownSeconds === 86_400n : true;
  const cooldownLabel = dailyCooldown ? "Claimed today" : "Limit reached";

  const badge: { label: string; kind: "success" | "info" | "warning" | "neutral" } =
    txState.status === "signing"
      ? { label: "Confirm in wallet", kind: "info" }
      : txState.status === "pending"
        ? { label: "Pending", kind: "info" }
        : state?.status === "paused"
          ? { label: "Paused", kind: "neutral" }
          : state?.status === "empty"
            ? { label: "Empty", kind: "warning" }
            : account && state?.status === "cooldown"
              ? { label: cooldownLabel, kind: "info" }
              : !account
                ? { label: "Connect wallet", kind: "neutral" }
                : wrongChain
                  ? { label: "Wrong network", kind: "warning" }
                  : loading && !status
                    ? { label: "Checking…", kind: "neutral" }
                    : state?.status === "ready"
                      ? { label: "Ready", kind: "success" }
                      : { label: "Testnet", kind: "info" };

  const offerLine = status
    ? formatFaucetOffer(status.payouts, status.cooldownSeconds)
    : `Get test tokens to try Frog Farm on ${config.name}.`;

  const cooldownLine =
    account && state?.status === "cooldown"
      ? `Come back after ${formatCooldownTime(state.nextClaimAt)}.`
      : undefined;
  const emptyTokenSymbol =
    state?.status === "empty" ? state.payout.info?.symbol ?? shortAddress(state.payout.token) : undefined;

  const disabledReason = !account
    ? "Connect your wallet to claim test tokens."
    : wrongChain && !onSwitchChain
      ? `Use ${config.name} in your wallet to claim.`
      : undefined;

  const claimButtonLabel =
    txState.status === "signing"
      ? "Confirm in wallet…"
      : txState.status === "pending"
        ? "Claiming tokens…"
        : state?.status === "paused"
          ? "Faucet paused"
          : state?.status === "empty"
            ? "Faucet empty"
            : account && state?.status === "cooldown"
              ? cooldownLabel
              : "Claim test tokens";

  const canClickClaim = Boolean(account && onChain && state?.status === "ready" && !busy);
  const showSwitchButton = Boolean(wrongChain && !blockedByContract && !busy && onSwitchChain);

  const explorerName = explorerLabel(config);
  const pendingUrl = pendingHash ? explorerUrl(config, "tx", pendingHash) : undefined;
  const confirmedUrl = confirmedHash ? explorerUrl(config, "tx", confirmedHash) : undefined;
  const unconfirmedUrl = unconfirmedHash ? explorerUrl(config, "tx", unconfirmedHash) : undefined;
  const failedUrl = failedHash ? explorerUrl(config, "tx", failedHash) : undefined;
  const showBaseSepoliaGasLink = config.testnet && config.id === BASE_SEPOLIA_CHAIN_ID;

  const dataState = !account
    ? "disconnected"
    : wrongChain && !blockedByContract
      ? "wrong-chain"
      : state?.status ?? (loading ? "loading" : readError ? "error" : "idle");

  const rootClass = variant === "inline" ? "barn-allow-step faucet-card faucet-card--inline" : "barn-hero-card faucet-card";

  return (
    <section
      className={rootClass}
      data-faucet-mode="contract"
      data-faucet-state={dataState}
      aria-label="Claim test tokens yourself"
    >
      <div className="faucet-card-row">
        <div className="faucet-card-main">
          <SpotArt asset={art.seedSatchel} className="faucet-card-art" />
          <div className="faucet-card-copy">
            <div className="faucet-card-head">
              <h3>Claim test tokens yourself</h3>
              <Status label={badge.label} kind={badge.kind} />
            </div>

            <p className="small muted">Already have gas? Claim test tokens directly from the faucet contract.</p>

            {loading && !status ? (
              <p className="small muted">Checking test token faucet on {config.name}…</p>
            ) : readError && !status ? (
              <p className="small muted">Could not read the test token faucet right now.</p>
            ) : state?.status === "paused" ? (
              <p className="small">The test token faucet is paused right now. Try again later.</p>
            ) : state?.status === "empty" ? (
              <p className="small">
                The faucet is out of <strong>{emptyTokenSymbol}</strong> right now. Try again later.
              </p>
            ) : account && state?.status === "cooldown" ? (
              <>
                <p className="small">
                  <strong>{cooldownLine}</strong>
                </p>
                <p className="small muted">{offerLine}</p>
              </>
            ) : wrongChain ? (
              <>
                <p className="small">{offerLine}</p>
                <p className="small muted">Use {config.name} in your wallet to claim.</p>
              </>
            ) : (
              <p className="small">{offerLine}</p>
            )}

            {showBaseSepoliaGasLink && (
              <p className="small muted faucet-gas-line">
                Need test ETH for network fees?{" "}
                <a
                  className="text-link"
                  href={BASE_SEPOLIA_GAS_FAUCET_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  Base Sepolia faucet <Icon name="external" />
                </a>
              </p>
            )}
          </div>
        </div>

        <div className="faucet-card-actions">
          {readError && !status && onRetry ? (
            <button type="button" className="game-btn game-btn-wood game-btn-sm" onClick={onRetry}>
              Try again
            </button>
          ) : showSwitchButton ? (
            <button type="button" className="game-btn game-btn-wood game-btn-sm" onClick={onSwitchChain}>
              Use {config.name}
            </button>
          ) : (
            <button
              type="button"
              className="game-btn game-btn-wood game-btn-sm"
              disabled={!canClickClaim}
              onClick={onClaim}
            >
              <Icon name="sprout" /> {claimButtonLabel}
            </button>
          )}
          {!busy && !showSwitchButton && !canClickClaim && disabledReason && (
            <small className="barn-disabled-reason">{disabledReason}</small>
          )}
        </div>
      </div>

      {pendingHash && (
        <Notice kind="info">
          <strong>Claim submitted.</strong> Waiting for confirmation.{" "}
          {pendingUrl ? (
            <a className="text-link" href={pendingUrl} target="_blank" rel="noopener noreferrer">
              View on {explorerName} <Icon name="external" />
            </a>
          ) : (
            <span className="mono">{shortAddress(pendingHash)}</span>
          )}
        </Notice>
      )}

      {confirmedHash && (
        <Notice kind="success">
          <strong>Test tokens claimed.</strong> Your balances are refreshing.{" "}
          {confirmedUrl ? (
            <a className="text-link" href={confirmedUrl} target="_blank" rel="noopener noreferrer">
              View on {explorerName} <Icon name="external" />
            </a>
          ) : (
            <span className="mono">{shortAddress(confirmedHash)}</span>
          )}
        </Notice>
      )}

      {unconfirmedHash && txState.status === "unconfirmed" && (
        <Notice kind="warning">
          <strong>Claim submitted, still waiting for confirmation.</strong>{" "}
          {unconfirmedUrl ? (
            <a className="text-link" href={unconfirmedUrl} target="_blank" rel="noopener noreferrer">
              Check on {explorerName} <Icon name="external" />
            </a>
          ) : (
            <span className="mono">{shortAddress(unconfirmedHash)}</span>
          )}
        </Notice>
      )}

      {cancelled && (
        <p className="small muted" role="status">
          <strong>You cancelled in your wallet. Nothing was sent.</strong>
        </p>
      )}

      {claimError && !cancelled && (
        <Notice kind="danger">
          {claimError}
          {failedUrl && (
            <>
              {" "}
              <a className="text-link" href={failedUrl} target="_blank" rel="noopener noreferrer">
                View on {explorerName} <Icon name="external" />
              </a>
            </>
          )}
        </Notice>
      )}
    </section>
  );
}

function FaucetCardSession({
  config,
  faucet,
  account,
  onChain,
  variant,
  onClaimed,
}: {
  config: ChainConfig;
  faucet: Address;
  account?: Address;
  onChain: boolean;
  variant: "card" | "inline";
  onClaimed?: () => void;
}) {
  const client = usePublicClient({ chainId: config.id });
  const wagmi = useConfig();
  const { mutate: switchChain } = useSwitchChain();
  const tx = useTx();
  const [claimError, setClaimError] = useState<string>();
  const [cancelled, setCancelled] = useState(false);

  const statusQuery = useQuery<FaucetStatus>({
    queryKey: ["faucetStatus", config.id, faucet.toLowerCase(), account?.toLowerCase() ?? "guest"],
    enabled: Boolean(client),
    queryFn: () => readEnrichedFaucetStatus(client!, config, account),
  });

  const handleClaim = useCallback(async () => {
    if (!account || !onChain || !client) return;
    setClaimError(undefined);
    setCancelled(false);

    const call = buildFaucetClaim(config);
    const enrichedConfig = statusQuery.data
      ? {
          ...config,
          tokens: [
            ...config.tokens,
            ...statusQuery.data.payouts.flatMap((p) => (p.info ? [p.info] : [])),
          ],
        }
      : config;
    let userRejected = false;

    const outcome = await tx.run(config.id, async () => {
      const connection = getConnection(wagmi);
      if (connection.chainId !== call.chainId || !connection.address || connection.address.toLowerCase() !== account.toLowerCase()) {
        throw new Error(`Use ${config.name} in your wallet to claim test tokens.`);
      }
      try {
        await client.call({ account, to: call.to, data: call.data, value: call.value });
      } catch (simErr) {
        const friendly = faucetErrorMessage(simErr, enrichedConfig);
        throw new Error(friendly ?? errorMessage(simErr));
      }
      try {
        return await sendTransaction(wagmi, {
          chainId: call.chainId,
          account,
          to: call.to,
          data: call.data,
          value: call.value || undefined,
        });
      } catch (sendErr) {
        if (isWalletRejection(sendErr)) {
          userRejected = true;
          throw sendErr;
        }
        const friendly = faucetErrorMessage(sendErr, enrichedConfig);
        throw friendly ? new Error(friendly) : sendErr;
      }
    });

    if (userRejected) {
      setCancelled(true);
      tx.reset();
      return;
    }

    if (outcome.kind === "confirmed") {
      await statusQuery.refetch();
      onClaimed?.();
      return;
    }

    if (outcome.kind === "reverted") {
      setClaimError("The faucet claim reverted on-chain. Check your cooldown and try again.");
      await statusQuery.refetch();
      return;
    }
  }, [account, onChain, client, config, tx, wagmi, statusQuery, onClaimed]);

  const displayedError =
    claimError ?? (tx.state.status === "failed" && !cancelled ? tx.state.error : undefined);

  return (
    <FaucetCardView
      config={config}
      account={account}
      onChain={onChain}
      status={statusQuery.data}
      loading={statusQuery.isLoading}
      readError={statusQuery.error ? errorMessage(statusQuery.error) : undefined}
      txState={tx.state}
      claimError={displayedError}
      cancelled={cancelled}
      onClaim={() => void handleClaim()}
      onSwitchChain={() => switchChain({ chainId: config.id as SupportedChainId })}
      onRetry={() => void statusQuery.refetch()}
      variant={variant}
    />
  );
}

// ---------------------------------------------------------------------------------------------------------------------
// Unified testnet funding entry point & create-vault low-HBAR helper
// ---------------------------------------------------------------------------------------------------------------------

/**
 * Connected or pre-connect testnet funding card.
 * Uses the address-input drip API ("Send test funds", no wallet connection or signature required) when
 * `NEXT_PUBLIC_DRIP_URL_<chainId>` is configured, and falls back to the secondary on-chain `TestnetFaucet.claim()`
 * path only on chains where no drip exists. Renders nothing on mainnets.
 */
export function FaucetCard({
  variant = "card",
  contextNote,
  onClaimed,
}: {
  variant?: "card" | "inline";
  contextNote?: string;
  onClaimed?: () => void;
}) {
  const { config, account, walletChainId } = useFarm();

  const drip = dripConfig(config);
  if (drip) {
    return (
      <DripCardSession
        key={`drip:${config.id}`}
        config={config}
        drip={drip}
        account={account}
        variant={variant}
        contextNote={contextNote}
        onClaimed={onClaimed}
      />
    );
  }

  const faucet = faucetAddress(config);
  if (!faucet) return null;

  const onChain = Boolean(account && walletChainId === config.id);

  return (
    <FaucetCardSession
      key={`faucet:${config.id}:${account?.toLowerCase() ?? "none"}`}
      config={config}
      faucet={faucet}
      account={account}
      onChain={onChain}
      variant={variant}
      onClaimed={onClaimed}
    />
  );
}

/**
 * Create-vault helper: when Hedera testnet's drip API is enabled and the connected wallet holds
 * under 6 HBAR (vault creation costs about 5 HBAR), shows the inline "Send test funds" drip card.
 */
export function VaultCreationDripCard({ onFunded }: { onFunded?: () => void }) {
  const { config, account } = useFarm();
  const drip = dripConfig(config);
  if (!drip || !account || config.nativeSymbol !== "HBAR") return null;

  return <VaultCreationDripBalanceCheck config={config} account={account} onFunded={onFunded} />;
}

function VaultCreationDripBalanceCheck({
  config,
  account,
  onFunded,
}: {
  config: ChainConfig;
  account: Address;
  onFunded?: () => void;
}) {
  const client = usePublicClient({ chainId: config.id });
  const balanceQuery = useQuery<bigint>({
    queryKey: ["walletNativeBalance", config.id, account.toLowerCase()],
    enabled: Boolean(client),
    queryFn: () => client!.getBalance({ address: account }),
  });

  if (!needsVaultCreationFunds(config, balanceQuery.data)) return null;

  const balanceLabel = formatNativeBalance(balanceQuery.data!, config);
  const contextNote = `Creating a vault uses about 5 HBAR. Your wallet has ${balanceLabel}.`;

  return (
    <FaucetCard
      variant="inline"
      contextNote={contextNote}
      onClaimed={() => {
        void balanceQuery.refetch();
        onFunded?.();
      }}
    />
  );
}
