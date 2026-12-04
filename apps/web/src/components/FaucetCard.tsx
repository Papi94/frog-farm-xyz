"use client";

import { useQuery } from "@tanstack/react-query";
import { useCallback, useState } from "react";
import { zeroAddress, type Address, type PublicClient } from "viem";
import { useConfig, usePublicClient, useSwitchChain } from "wagmi";
import { getConnection, sendTransaction } from "wagmi/actions";
import { erc20Abi } from "@/abi";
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
 * Pure testnet token faucet card showing contract-read token amounts and honest states:
 * wallet not connected, wrong chain, ready, cooldown or limit reached, empty, paused,
 * pending, success with explorer link, and failure.
 * Renders nothing on chains without a configured testnet faucet (never on mainnets, never gas).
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
              : "Get test tokens";

  const canClickClaim = Boolean(account && onChain && state?.status === "ready" && !busy);
  const showSwitchButton = Boolean(wrongChain && !blockedByContract && !busy && onSwitchChain);

  const explorerName = explorerLabel(config);
  const pendingUrl = pendingHash ? explorerUrl(config, "tx", pendingHash) : undefined;
  const confirmedUrl = confirmedHash ? explorerUrl(config, "tx", confirmedHash) : undefined;
  const unconfirmedUrl = unconfirmedHash ? explorerUrl(config, "tx", unconfirmedHash) : undefined;
  const failedUrl = failedHash ? explorerUrl(config, "tx", failedHash) : undefined;

  const dataState = !account
    ? "disconnected"
    : wrongChain && !blockedByContract
      ? "wrong-chain"
      : state?.status ?? (loading ? "loading" : readError ? "error" : "idle");

  const rootClass = variant === "inline" ? "barn-allow-step faucet-card faucet-card--inline" : "barn-hero-card faucet-card";

  return (
    <section
      className={rootClass}
      data-faucet-state={dataState}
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

/**
 * Connected testnet token faucet card.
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
  const { config, account, walletChainId } = useFarm();
  const faucet = faucetAddress(config);
  if (!faucet) return null;

  const onChain = Boolean(account && walletChainId === config.id);

  return (
    <FaucetCardSession
      key={`${config.id}:${account?.toLowerCase() ?? "none"}`}
      config={config}
      faucet={faucet}
      account={account}
      onChain={onChain}
      variant={variant}
      onClaimed={onClaimed}
    />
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
