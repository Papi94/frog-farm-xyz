"use client";

import Link from "next/link";
import { onboardCopy } from "@/lib/onboarding";
import type { Address } from "viem";
import { Icon } from "@/components/icons";
import { AddressText, explorerUrl, Notice, Status } from "@/components/ui";
import { vaultHref } from "@/components/FarmContext";
import { FieldLoading } from "@/components/VaultGate";
import type { ChainConfig } from "@/config/chains";
import type { WalletSessionState } from "@/lib/auth/session";
import { shortAddress } from "@/lib/format";
import {
  describeProposalStatus,
  sortProposalsForInbox,
  type ProposalsPageProposal,
} from "@/lib/indexer/proposals";
import { ByoBadge } from "./ByoBadge";
import {
  formatGrantEndDate,
  proposalDismissId,
  summarizeIndexedProposal,
} from "./byoView";

export type InboxFeedState =
  | { kind: "no-vault" }
  | { kind: "not-configured"; message: string }
  | { kind: "loading" }
  | {
      kind: "sign-in-required";
      reason: "sign-in-required" | "not-vault-owner";
      message: string;
    }
  | { kind: "error"; message: string }
  | {
      kind: "ready";
      vault: Address;
      items: readonly ProposalsPageProposal[];
      stale: boolean;
      staleReason?: string;
      indexedBlock?: number;
      hasMore: boolean;
      loadingMore?: boolean;
      loadMoreError?: string;
      emptyNote?: string;
    };

export interface IndexedProposalsListProps {
  config: ChainConfig;
  feed: InboxFeedState;
  vaultOptions?: readonly Address[];
  selectedVault?: Address;
  onSelectVault?: (vault: Address) => void;
  selectedProposalId?: string;
  dismissedIds?: readonly string[];
  walletSession?: WalletSessionState;
  /** A wallet is connected, so the no-vault state asks for a vault rather than a connection. */
  connected?: boolean;
  onOpenProposal: (item: ProposalsPageProposal) => void;
  onRefresh?: () => void;
  onLoadMore?: () => void;
  onOpenSignIn?: () => void;
}

/**
 * Pure, props-driven indexer-backed proposals inbox list.
 * Sorts pending first, then executed, superseded, and expired, and labels the list strictly as advisory.
 * Opening any item launches the U5 fragment-link review flow where the browser re-verifies on-chain.
 */
export function IndexedProposalsList({
  config,
  feed,
  vaultOptions = [],
  selectedVault,
  onSelectVault,
  selectedProposalId,
  dismissedIds = [],
  walletSession,
  connected = false,
  onOpenProposal,
  onRefresh,
  onLoadMore,
  onOpenSignIn,
}: IndexedProposalsListProps) {
  const showVaultPicker = vaultOptions.length > 1 && onSelectVault && selectedVault;

  const renderVaultPicker = () =>
    showVaultPicker ? (
      <label className="fh-vault-picker ff-inbox-vault-picker">
        <span className="small muted">Vault</span>
        <select
          aria-label="Vault for agent requests"
          value={selectedVault}
          onChange={(event) => onSelectVault(event.target.value as Address)}
        >
          {vaultOptions.map((vault) => (
            <option key={vault} value={vault}>
              {shortAddress(vault)}
            </option>
          ))}
        </select>
      </label>
    ) : null;

  if (feed.kind === "no-vault") {
    return (
      <section className="barn-hero-card ff-inbox-feed-card" data-inbox-feed="no-vault">
        <header className="barn-hero-rail">
          <ByoBadge showArt compact />
          <span className="badge">{config.name}</span>
        </header>
        <div className="byo-section-body">
          <h2>Your agent inbox</h2>
          <p className="small muted">
            {connected && vaultOptions.length === 0
              ? `${onboardCopy("vault-first-body")} You can also paste any request link below.`
              : connected
                ? "Pick a vault to check pending and recent agent requests from the indexer. You can also paste any request link below."
                : "Connect your owner wallet or pick a vault to check pending and recent agent requests from the indexer. You can also paste any request link below without connecting first."}
          </p>
          <div className="actions">
            {connected && vaultOptions.length === 0 ? (
              <Link className="game-btn game-btn-gold game-btn-sm" href="/deploy">
                <Icon name="plus" /> {onboardCopy("create-vault")}
              </Link>
            ) : !connected ? (
              <Link className="game-btn game-btn-gold game-btn-sm" href="/connect">
                <Icon name="wallet" /> Connect wallet
              </Link>
            ) : null}
            <Link className="text-link small" href="/agents/pair">
              Pair an agent <Icon name="arrow" />
            </Link>
          </div>
        </div>
      </section>
    );
  }

  if (feed.kind === "not-configured") {
    return (
      <section className="barn-hero-card ff-inbox-feed-card" data-inbox-feed="not-configured">
        <header className="barn-hero-rail">
          <ByoBadge showArt compact />
          <Status label="Links only" kind="neutral" />
        </header>
        <div className="byo-section-body">
          <Notice kind="info">
            <strong>{feed.message}</strong> Paste a request link printed by your agent below to verify and review it locally.
          </Notice>
        </div>
      </section>
    );
  }

  if (feed.kind === "loading") {
    return (
      <section className="barn-hero-card ff-inbox-feed-card" data-inbox-feed="loading">
        <header className="barn-hero-rail">
          <ByoBadge showArt compact />
          <div className="actions">
            {renderVaultPicker()}
            <Status label="Checking indexer" kind="info" />
          </div>
        </header>
        <div className="byo-section-body">
          <FieldLoading label="Loading agent requests from the indexer" />
        </div>
      </section>
    );
  }

  if (feed.kind === "sign-in-required") {
    const unavailableHere = walletSession?.status === "unavailable";
    const otherAccount = walletSession?.status === "other-account";
    const ownerOnlySignedIn =
      feed.reason === "not-vault-owner" && walletSession?.status === "signed-in";

    const detail = unavailableHere
      ? "Requests for this vault require wallet sign-in, which works on frogfarm.xyz. You can still paste a request link below to verify it locally."
      : otherAccount
        ? "Signed in with another wallet. Switch sign-in to the connected owner wallet to view requests for this vault."
        : ownerOnlySignedIn
          ? "Only the vault owner wallet can view requests stored on the indexer for this vault."
          : "Sign a message with your owner wallet to load requests from the indexer. It is not a transaction and moves no funds.";

    const showSignInButton = !unavailableHere && !ownerOnlySignedIn && Boolean(onOpenSignIn);

    return (
      <section
        className="barn-hero-card ff-inbox-feed-card"
        data-inbox-feed="gated"
        data-inbox-gate-reason={feed.reason}
      >
        <header className="barn-hero-rail">
          <ByoBadge showArt compact />
          <div className="actions">
            {renderVaultPicker()}
            <Status label="Sign in required" kind="neutral" />
          </div>
        </header>
        <div className="byo-section-body">
          <div className="ff-withheld-box" role="note">
            <span className="ff-withheld-icon" aria-hidden="true">
              <Icon name="lock" />
            </span>
            <div className="ff-withheld-copy">
              <strong>Sign in to see requests</strong>
              <p>{detail}</p>
            </div>
            {showSignInButton && (
              <div className="ff-withheld-action">
                <button
                  type="button"
                  className="game-btn game-btn-gold game-btn-sm"
                  onClick={onOpenSignIn}
                >
                  <Icon name="lock" /> {otherAccount ? "Switch sign-in" : "Sign in"}
                </button>
              </div>
            )}
          </div>
        </div>
      </section>
    );
  }

  if (feed.kind === "error") {
    return (
      <section className="barn-hero-card ff-inbox-feed-card" data-inbox-feed="error">
        <header className="barn-hero-rail">
          <ByoBadge showArt compact />
          <div className="actions">
            {renderVaultPicker()}
            <Status label="Unavailable" kind="danger" />
          </div>
        </header>
        <div className="byo-section-body">
          <Notice kind="danger">
            <strong>Could not load agent requests from the indexer.</strong> {feed.message}
          </Notice>
          <div className="actions">
            {onRefresh && (
              <button type="button" className="game-btn game-btn-wood game-btn-sm" onClick={onRefresh}>
                Try again
              </button>
            )}
          </div>
        </div>
      </section>
    );
  }

  const sorted = sortProposalsForInbox(feed.items);
  const pendingCount = sorted.filter((item) => item.status === "pending").length;
  const isEmpty = sorted.length === 0;

  return (
    <section
      className="barn-hero-card ff-inbox-feed-card"
      data-inbox-feed={isEmpty ? "empty" : feed.stale ? "stale" : "ready"}
      data-inbox-stale={feed.stale ? "true" : "false"}
    >
      <header className="barn-hero-rail ff-inbox-feed-rail">
        <div className="ff-inbox-feed-title">
          <ByoBadge showArt compact />
          <span className="badge">{config.name}</span>
          {pendingCount > 0 && (
            <Status label={`${pendingCount} pending`} kind="warning" />
          )}
          {feed.stale ? (
            <Status label="Stale" kind="warning" />
          ) : feed.indexedBlock !== undefined ? (
            <span className="badge" title="Advisory indexer snapshot, polled while this tab is open">
              Block {feed.indexedBlock.toLocaleString()}
            </span>
          ) : null}
        </div>
        <div className="actions">
          {renderVaultPicker()}
          {onRefresh && (
            <button type="button" className="game-btn game-btn-parchment game-btn-sm" onClick={onRefresh}>
              Refresh
            </button>
          )}
        </div>
      </header>

      <div className="byo-section-body">
        <div className="ff-inbox-feed-meta">
          <p className="small muted">
            Vault <AddressText config={config} address={feed.vault} /> · Advisory list from the indexer. Opening any request verifies its signature in your browser and re-checks your vault on-chain before you sign.
          </p>
        </div>

        {feed.stale && (
          <Notice kind="warning">
            <div className="ff-inbox-stale-row">
              <span>
                <strong>List may be stale.</strong>{" "}
                {feed.staleReason ??
                  "The indexer did not refresh recently. Showing the last list loaded; opening any request still verifies on-chain."}
              </span>
              {onRefresh && (
                <button type="button" className="game-btn game-btn-wood game-btn-sm" onClick={onRefresh}>
                  Refresh now
                </button>
              )}
            </div>
          </Notice>
        )}

        {isEmpty ? (
          <div className="ff-inbox-empty">
            <h3>No agent requests yet</h3>
            <p className="small muted">
              {feed.emptyNote ??
                "When your own agent sends a permission or stop request to the indexer for this vault, it appears here automatically while this tab is open."}
            </p>
          </div>
        ) : (
          <ol className="ff-inbox-list" aria-label="Indexer-backed agent requests">
            {sorted.map((item) => {
              const statusInfo = describeProposalStatus(item.status);
              const preview = summarizeIndexedProposal(item, config.id);
              const isSelected = selectedProposalId === item.id;
              const dismissId = proposalDismissId({
                vault: item.request.proposal.vault,
                operator: item.operator,
                nonce: BigInt(item.nonce),
                kind: item.kind,
              });
              const isDismissed = dismissedIds.includes(dismissId);
              const executedTxUrl = item.executed
                ? explorerUrl(config, "tx", item.executed.txHash)
                : undefined;

              return (
                <li
                  key={item.id}
                  className={`ff-inbox-row ff-inbox-row--${item.status}${isSelected ? " is-selected" : ""}`}
                  data-proposal-status={item.status}
                  data-proposal-id={item.id}
                >
                  <div className="ff-inbox-row-main">
                    <div className="ff-inbox-row-badges">
                      <Status label={statusInfo.label} kind={statusInfo.badgeKind} />
                      <span className="badge">{preview.kindLabel}</span>
                      {isDismissed && <Status label="Dismissed locally" kind="neutral" />}
                      {item.adapterWatch?.status === "adapter-changed" && <Status label="Code changed" kind="danger" />}
                    </div>

                    <h3 className="ff-inbox-row-headline">{preview.headline}</h3>

                    <p className="small ff-inbox-row-meaning">{statusInfo.meaning}</p>

                    {item.adapterWatch?.status === "adapter-changed" && (
                      <Notice kind="danger">
                        {item.status === "executed" ? (
                          <>
                            <strong>This adapter&apos;s code changed after you added it.</strong> Your agent holds.{" "}
                            <Link className="text-link" href={vaultHref("/adapters", item.request.proposal.vault)}>
                              Disable adapter
                            </Link>
                          </>
                        ) : (
                          <>
                            <strong>This adapter&apos;s code changed after your agent asked.</strong> Its checks will block it.
                          </>
                        )}
                      </Notice>
                    )}

                    {!preview.payloadValid && (
                      <p className="small muted">
                        Could not preview typed limits from this record. Open to verify the signature locally.
                      </p>
                    )}

                    {preview.reason && (
                      <p className="small muted ff-inbox-row-reason">
                        Reason:{" "}
                        {preview.reason.isCustomCode ? (
                          <code className="plan-watch-code">{preview.reason.text}</code>
                        ) : (
                          preview.reason.text
                        )}
                      </p>
                    )}

                    <div className="ff-inbox-row-facts small muted">
                      <span>
                        Signed by {item.proposerRole === "reporter" ? "authorized reporter" : "agent operator"}{" "}
                        <span className="mono">{shortAddress(item.proposer)}</span>
                      </span>
                      <span>Received {formatGrantEndDate(BigInt(item.receivedAt))}</span>
                      <span>Expires {formatGrantEndDate(BigInt(item.expiresAt))}</span>
                      {item.executed && (
                        <span>
                          Matched at block <span className="mono">{item.executed.block.toLocaleString()}</span>
                          {executedTxUrl ? (
                            <>
                              {" · "}
                              <a
                                className="text-link"
                                href={executedTxUrl}
                                target="_blank"
                                rel="noreferrer"
                              >
                                View transaction
                              </a>
                            </>
                          ) : null}
                        </span>
                      )}
                      {item.supersededBy && (
                        <span>
                          Replaced by <span className="mono">{shortAddress(item.supersededBy)}</span>
                        </span>
                      )}
                    </div>
                  </div>

                  <div className="ff-inbox-row-actions">
                    <button
                      type="button"
                      className={`game-btn game-btn-sm ${item.status === "pending" ? "game-btn-gold" : "game-btn-parchment"}`}
                      aria-current={isSelected ? "true" : undefined}
                      onClick={() => onOpenProposal(item)}
                    >
                      <Icon name="shield" /> {isSelected ? "Loaded in review" : statusInfo.actionLabel}
                    </button>
                  </div>
                </li>
              );
            })}
          </ol>
        )}

        {feed.loadMoreError && <Notice kind="danger">{feed.loadMoreError}</Notice>}

        {feed.hasMore && onLoadMore && (
          <div className="actions">
            <button
              type="button"
              className="game-btn game-btn-parchment game-btn-sm"
              disabled={feed.loadingMore}
              onClick={onLoadMore}
            >
              {feed.loadingMore ? "Loading older requests…" : "Load older requests"}
            </button>
          </div>
        )}
      </div>
    </section>
  );
}
