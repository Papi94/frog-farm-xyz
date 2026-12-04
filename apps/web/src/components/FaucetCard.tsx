"use client";

import { useQuery } from "@tanstack/react-query";
import { useCallback, useState } from "react";
import type { Address } from "viem";
import { useConfig, usePublicClient, useSwitchChain } from "wagmi";
import { getConnection, sendTransaction } from "wagmi/actions";
import { art } from "@/art/manifest";
import { useFarm } from "@/components/FarmContext";
import { Icon } from "@/components/icons";
import { SpotArt } from "@/components/SpotArt";
import { explorerUrl, Notice, Status } from "@/components/ui";
import type { ChainConfig } from "@/config/chains";
import type { SupportedChainId } from "@/config/wagmi";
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
import { formatDuration, shortAddress } from "@/lib/format";
import { useTx } from "@/lib/hooks";
import type { TxState } from "@/lib/tx";

export const HEDERA_HBAR_FAUCET_URL = "https://portal.hedera.com/faucet";

const UTC_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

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

export interface FaucetCardViewProps {
  config: ChainConfig;
  account?: Address;
  canSign: boolean;
  status?: FaucetStatus;
  loading?: boolean;
  readError?: string;
  txState: TxState;
  claimError?: string;
  cancelled?: boolean;
  onClaim: () => void;
  onSwitchChain?: () => void;
  onRetry?: () => void;
  /** "card" for Home and Vault deposit area; "inline" inside DepositForm when wallet has no tUSDC. */
  variant?: "card" | "inline";
}

/**
 * Pure testnet faucet card showing contract-read payout amounts, ready/cooldown/empty/paused states,
 * an explicit Hedera test HBAR faucet link, and claim status feedback.
 * Renders nothing on chains where `faucetAddress(config)` is undefined (never on mainnets).
 */
export function FaucetCardView({
  config,
  account,
  canSign,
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
  const confirmedHash = txState.status === "confirmed" ? txState.hash : undefined;
  const unconfirmedHash = txState.status === "unconfirmed" ? txState.hash : undefined;

  const badge: { label: string; kind: "success" | "info" | "warning" | "neutral" } = loading && !status
    ? { label: "Checking…", kind: "neutral" }
    : state?.status === "ready"
      ? { label: "Ready", kind: "success" }
      : state?.status === "cooldown"
        ? { label: "Claimed today", kind: "info" }
        : state?.status === "empty"
          ? { label: "Empty", kind: "warning" }
          : state?.status === "paused"
            ? { label: "Paused", kind: "neutral" }
            : { label: "Testnet", kind: "info" };

  const offerLine = status
    ? formatFaucetOffer(status.payouts, status.cooldownSeconds)
    : `Get test tokens to try Frog Farm on ${config.name}. Once a day.`;

  const cooldownLine =
    state?.status === "cooldown" ? `Come back after ${formatCooldownTime(state.nextClaimAt)}.` : undefined;
  const emptyTokenSymbol =
    state?.status === "empty" ? state.payout.info?.symbol ?? shortAddress(state.payout.token) : undefined;

  const disabledReason = !account
    ? "Connect your wallet to claim test tokens."
    : undefined;

  const claimButtonLabel =
    txState.status === "signing"
      ? "Confirm in wallet…"
      : txState.status === "pending"
        ? "Claiming tokens…"
        : state?.status === "cooldown"
          ? "Claimed today"
          : state?.status === "empty"
            ? "Faucet empty"
            : state?.status === "paused"
              ? "Faucet paused"
              : "Get test tokens";

  const canClickClaim = Boolean(account && canSign && state?.status === "ready" && !busy);
  const showSwitchButton = Boolean(account && !canSign && state?.status === "ready" && onSwitchChain);

  const txExplorerUrl = confirmedHash
    ? explorerUrl(config, "tx", confirmedHash)
    : unconfirmedHash
      ? explorerUrl(config, "tx", unconfirmedHash)
      : undefined;

  const rootClass = variant === "inline" ? "barn-allow-step faucet-card faucet-card--inline" : "barn-hero-card faucet-card";

  return (
    <section
      className={rootClass}
      data-faucet-state={state?.status ?? (loading ? "loading" : readError ? "error" : "idle")}
      aria-label="Get test tokens"
    >
      <div className="faucet-card-row">
        <div className="faucet-card-main">
          <SpotArt asset={art.seedSatchel} className="faucet-card-art" />
          <div className="faucet-card-copy">
            <div className="faucet-card-head">
              <h3>Get test tokens</h3>
              <Status label={badge.label} kind={badge.kind} />
            </div>

            {loading && !status ? (
              <p className="small muted">Checking test token faucet on {config.name}…</p>
            ) : readError && !status ? (
              <p className="small muted">Could not read the test token faucet right now.</p>
            ) : state?.status === "cooldown" ? (
              <>
                <p className="small">
                  <strong>{cooldownLine}</strong>
                </p>
                <p className="small muted">{offerLine}</p>
              </>
            ) : state?.status === "empty" ? (
              <p className="small">
                The faucet is out of <strong>{emptyTokenSymbol}</strong> right now. Try again later.
              </p>
            ) : state?.status === "paused" ? (
              <p className="small">The test token faucet is paused right now. Try again later.</p>
            ) : (
              <p className="small">{offerLine}</p>
            )}

            {config.nativeSymbol === "HBAR" && (
              <p className="small muted faucet-hbar-line">
                You also need a little test HBAR for network fees.{" "}
                <a
                  className="text-link"
                  href={HEDERA_HBAR_FAUCET_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  Get test HBAR <Icon name="external" />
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
              className="game-btn game-btn-gold game-btn-sm"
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

      {confirmedHash && (
        <Notice kind="success">
          <strong>Test tokens claimed.</strong> Your balances are refreshing.{" "}
          {txExplorerUrl ? (
            <a className="text-link" href={txExplorerUrl} target="_blank" rel="noopener noreferrer">
              View receipt <Icon name="external" />
            </a>
          ) : (
            <span className="mono">{shortAddress(confirmedHash)}</span>
          )}
        </Notice>
      )}

      {unconfirmedHash && txState.status === "unconfirmed" && (
        <Notice kind="warning">
          <strong>Claim submitted, still waiting for confirmation.</strong>{" "}
          {txExplorerUrl ? (
            <a className="text-link" href={txExplorerUrl} target="_blank" rel="noopener noreferrer">
              Check receipt <Icon name="external" />
            </a>
          ) : (
            <span className="mono">{shortAddress(unconfirmedHash)}</span>
          )}
        </Notice>
      )}

      {cancelled && (
        <p className="small muted" role="status">
          <strong>You cancelled in MetaMask. Nothing was sent.</strong>
        </p>
      )}

      {claimError && !cancelled && <Notice kind="danger">{claimError}</Notice>}
    </section>
  );
}

/**
 * Connected testnet faucet card.
 * Reads on-chain faucet status via `readFaucetStatus`, submits `buildFaucetClaim` through `useTx` (`executeTx`),
 * decodes reverts with `faucetErrorMessage`, and refreshes balances after claiming.
 */
export function FaucetCard({
  variant = "card",
  onClaimed,
}: {
  variant?: "card" | "inline";
  onClaimed?: () => void;
}) {
  const { config, account, canSign } = useFarm();
  const faucet = faucetAddress(config);
  if (!faucet) return null;

  return (
    <FaucetCardSession
      key={`${config.id}:${account?.toLowerCase() ?? "none"}`}
      config={config}
      faucet={faucet}
      account={account}
      canSign={canSign}
      variant={variant}
      onClaimed={onClaimed}
    />
  );
}

function FaucetCardSession({
  config,
  faucet,
  account,
  canSign,
  variant,
  onClaimed,
}: {
  config: ChainConfig;
  faucet: Address;
  account?: Address;
  canSign: boolean;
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
    queryKey: ["faucetStatus", config.id, faucet?.toLowerCase(), account?.toLowerCase()],
    enabled: Boolean(client && faucet && account),
    queryFn: () => readFaucetStatus(client!, config, account!),
  });

  const handleClaim = useCallback(async () => {
    if (!account || !canSign || !faucet || !client) return;
    setClaimError(undefined);
    setCancelled(false);

    const call = buildFaucetClaim(config);
    let userRejected = false;

    const outcome = await tx.run(config.id, async () => {
      const connection = getConnection(wagmi);
      if (connection.chainId !== call.chainId || !connection.address || connection.address.toLowerCase() !== account.toLowerCase()) {
        throw new Error(`Use ${config.name} in your wallet to claim test tokens.`);
      }
      try {
        await client.call({ account, to: call.to, data: call.data, value: call.value });
      } catch (simErr) {
        const friendly = faucetErrorMessage(simErr, config);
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
        const friendly = faucetErrorMessage(sendErr, config);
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
  }, [account, canSign, faucet, client, config, tx, wagmi, statusQuery, onClaimed]);

  const displayedError =
    claimError ?? (tx.state.status === "failed" && !cancelled ? tx.state.error : undefined);

  return (
    <FaucetCardView
      config={config}
      account={account}
      canSign={canSign}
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
