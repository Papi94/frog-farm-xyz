"use client";

import { useCallback, useState, type ReactNode } from "react";
import type { Address } from "viem";
import type { ChainConfig } from "@/config/chains";
import type { PageRequest } from "@/lib/reports/indexer";
import { executionMatches } from "@/lib/reports/presentation";
import type { ReportRow } from "@/lib/reports/stream";
import { useReports } from "@/lib/reports/useReports";
import { describeActivity, type ActivityText } from "@/lib/activityText";
import type { ActivityItem, VaultState } from "@/lib/chainReads";
import { tokenMeta, type TokenMeta } from "@/lib/tokens";
import { FarmhandReports, ReportEntry, ReportProofDialog } from "./FarmhandReports";
import { useWalletSessionContext } from "./WalletSessionContext";
import { Icon } from "./icons";
import { EmptyState, explorerUrl, Kv, Modal, Status } from "./ui";

function argText(value: unknown): string {
  if (Array.isArray(value)) return value.map(argText).join(", ");
  return String(value);
}

export interface ActivityActionGroup {
  key: string;
  transactionHash: string | null;
  blockNumber: bigint | null;
  summary: ActivityText;
  items: ActivityItem[];
}

/**
 * Groups low-level contract logs emitted by one transaction into a single plain-language user action,
 * keeping individual contract events tucked behind an expandable disclosure.
 */
export function groupActivityByAction(
  items: readonly ActivityItem[],
  meta: (token: Address) => TokenMeta,
): ActivityActionGroup[] {
  const groups: ActivityActionGroup[] = [];
  const byTx = new Map<string, ActivityItem[]>();
  const order: Array<{ key: string; tx: string | null; items: ActivityItem[] }> = [];

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item.transactionHash) {
      const key = item.transactionHash.toLowerCase();
      let list = byTx.get(key);
      if (!list) {
        list = [];
        byTx.set(key, list);
        order.push({ key, tx: item.transactionHash, items: list });
      }
      list.push(item);
    } else {
      order.push({ key: `item-${i}-${item.logIndex}`, tx: null, items: [item] });
    }
  }

  for (const entry of order) {
    if (entry.items.length === 1) {
      const only = entry.items[0];
      groups.push({
        key: entry.key,
        transactionHash: entry.tx,
        blockNumber: only.blockNumber,
        summary: describeActivity(only, meta),
        items: entry.items,
      });
      continue;
    }

    const grants = entry.items.filter((e) => e.kind === "GrantCreated");
    const revokes = entry.items.filter((e) => e.kind === "GrantRevoked");
    const tokens = entry.items.filter((e) => e.kind === "TokenSet");
    const swaps = entry.items.filter((e) => e.kind === "Executed");
    const primary = entry.items[0];

    let summary: ActivityText;
    if (swaps.length > 0) {
      summary = describeActivity(swaps[0], meta);
    } else if (grants.length > 0) {
      const pairs = [...new Set(grants.map((g) => `${meta(g.args.tokenIn as Address).symbol} to ${meta(g.args.tokenOut as Address).symbol}`))];
      summary = {
        title: revokes.length > 0
          ? `You updated ${grants.length} ${grants.length === 1 ? "permission" : "permissions"}`
          : `You signed ${grants.length} ${grants.length === 1 ? "permission" : "permissions"}`,
        summary: pairs.length > 0
          ? `${pairs.join(", ")}.`
          : `${entry.items.length} on-chain setup steps confirmed in one transaction.`,
        label: revokes.length > 0 ? "Updated" : "Hired",
        kind: "info",
        icon: "permit",
      };
    } else if (revokes.length > 0) {
      summary = {
        title: `You stopped ${revokes.length} ${revokes.length === 1 ? "permission" : "permissions"}`,
        summary: "Trading under these permissions is permanently stopped on-chain.",
        label: "Stopped",
        kind: "danger",
        icon: "lock",
      };
    } else if (tokens.length > 0) {
      summary = {
        title: `You updated ${tokens.length} allowed ${tokens.length === 1 ? "token" : "tokens"}`,
        summary: "Token rules updated on-chain in one transaction.",
        label: "Tokens set",
        kind: "neutral",
        icon: "leaf",
      };
    } else {
      const first = describeActivity(primary, meta);
      summary = {
        ...first,
        summary: `${first.summary} · ${entry.items.length} on-chain actions`,
      };
    }

    groups.push({
      key: entry.key,
      transactionHash: entry.tx,
      blockNumber: primary.blockNumber,
      summary,
      items: entry.items,
    });
  }

  return groups;
}

/** Vault events grouped by user action; raw contract events and arguments live inside disclosures. */
export function ActivityList({ items, chainItems, state, config, permit, inboundTransfersPartial }: {
  items: ActivityItem[]; chainItems: ActivityItem[]; state: VaultState; config: ChainConfig; permit?: bigint; inboundTransfersPartial?: boolean;
}) {
  const [open, setOpen] = useState<ActivityItem | null>(null);
  const [proof, setProof] = useState<ReportRow | null>(null);
  const { state: walletSession, openModal: openSignInModal } = useWalletSessionContext();
  const [selection, setSelection] = useState<{ vault: Address; grant: bigint; page?: PageRequest }>();
  const selected = selection?.vault === state.address ? selection : undefined;
  const grant = permit ?? selected?.grant ?? state.grants.find((item) => !item.revoked)?.id ?? state.grants[0]?.id;
  const page = selected?.grant === grant ? selected?.page : undefined;
  const reports = useReports(config, state, chainItems, grant, page);
  const reportRows = reports.isError ? [] : reports.data?.rows ?? [];
  const reportSessionAddress = reports.isError ? undefined : reports.data?.sessionAddress;
  const executionNotes = reportRows.map((row) => ({ row, event: items.find((event) => executionMatches(row, event)) }));
  const close = useCallback(() => setOpen(null), []);
  const closeProof = useCallback(() => setProof(null), []);
  const meta = (t: Address) => tokenMeta(state, t, config);
  const groups = groupActivityByAction(items, meta);
  const onPage = (page?: PageRequest) => {
    if (grant !== undefined) setSelection({ vault: state.address, grant, page });
  };
  const text = open ? describeActivity(open, meta) : undefined;
  const tx = open?.transactionHash ? explorerUrl(config, "tx", open.transactionHash) : undefined;
  return (
    <>
      {groups.length ? <section className="vault-ledger" aria-label="On-chain activity">
        <header className="vault-ledger-rail">
          <h2><Icon name="journal" /> Vault activity</h2>
          <span>Newest first</span>
        </header>
        <ol className="vault-ledger-events" role="list">
          {groups.map((group) => {
            const groupNotes = executionNotes.filter(({ event }) => event !== undefined && group.items.includes(event));
            if (group.items.length === 1) {
              const only = group.items[0];
              const t = group.summary;
              return (
                <li key={group.key}>
                  <button type="button" className="ws-activity-row" onClick={() => setOpen(only)}>
                    <span className={`ws-event-icon ws-event-${t.kind}`}>
                      <Icon name={t.icon} />
                    </span>
                    <span className="ws-event-main">
                      <span className="ws-event-title">{t.title}</span>
                      <span className="ws-event-summary">{t.summary}</span>
                    </span>
                    <span className="ws-event-status">
                      <Status label={t.label} kind={t.kind} />
                      <span>Block {group.blockNumber?.toString() ?? "pending"}</span>
                    </span>
                    <span className="ws-event-open" aria-hidden="true">
                      <Icon name="chevron" />
                    </span>
                  </button>
                  {only.kind === "Executed" && only.transactionHash && explorerUrl(config, "tx", only.transactionHash) && (
                    <p className="small" style={{ margin: "0 16px 8px 62px" }}>
                      <a className="text-link mono" href={explorerUrl(config, "tx", only.transactionHash)} target="_blank" rel="noreferrer">
                        Transaction {only.transactionHash.slice(0, 10)}… in block {group.blockNumber?.toString() ?? "pending"} ↗
                      </a>
                    </p>
                  )}
                  {groupNotes.map(({ row }) => <div key={row.record?.signature} className="report-execution">
                    <ReportEntry row={row} rows={reportRows} state={state} config={config} onProof={() => setProof(row)}
                      walletSession={walletSession} payloadSessionAddress={reportSessionAddress} onSignIn={openSignInModal} />
                  </div>)}
                </li>
              );
            }

            const t = group.summary;
            return (
              <li key={group.key}>
                <div className="ws-activity-row" style={{ cursor: "default" }}>
                  <span className={`ws-event-icon ws-event-${t.kind}`}>
                    <Icon name={t.icon} />
                  </span>
                  <span className="ws-event-main">
                    <span className="ws-event-title">{t.title}</span>
                    <span className="ws-event-summary">{t.summary}</span>
                  </span>
                  <span className="ws-event-status">
                    <Status label={t.label} kind={t.kind} />
                    {group.transactionHash && explorerUrl(config, "tx", group.transactionHash) ? (
                      <a className="text-link" href={explorerUrl(config, "tx", group.transactionHash)} target="_blank" rel="noreferrer">
                        Block {group.blockNumber?.toString() ?? "pending"} ↗
                      </a>
                    ) : (
                      <span>Block {group.blockNumber?.toString() ?? "pending"}</span>
                    )}
                  </span>
                </div>
                <details style={{ padding: "0 16px 12px 62px" }}>
                  <summary className="small muted" style={{ cursor: "pointer" }}>
                    Read the fine print · {group.items.length} contract events
                  </summary>
                  <div className="stack" style={{ marginTop: "8px", gap: "6px" }}>
                    {group.items.map((rawEvent, idx) => {
                      const rawText = describeActivity(rawEvent, meta);
                      return (
                        <button
                          key={`${rawEvent.transactionHash}-${rawEvent.logIndex}-${idx}`}
                          type="button"
                          className="ws-activity-row"
                          onClick={() => setOpen(rawEvent)}
                        >
                          <span className="ws-event-main">
                            <span className="ws-event-title">{rawText.title}</span>
                            <span className="ws-event-summary">{rawText.summary}</span>
                            <span className="ws-event-source">{rawEvent.kind}</span>
                          </span>
                          <span className="ws-event-open" aria-hidden="true">
                            <Icon name="chevron" />
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </details>
                {groupNotes.map(({ row }) => <div key={row.record?.signature} className="report-execution">
                  <ReportEntry row={row} rows={reportRows} state={state} config={config} onProof={() => setProof(row)}
                    walletSession={walletSession} payloadSessionAddress={reportSessionAddress} onSignIn={openSignInModal} />
                </div>)}
              </li>
            );
          })}
        </ol>
      </section> : <EmptyState title="No matching activity" description="Try another activity type or search." />}
      {/* Trades and vault events first; the agent's signed reports follow. */}
      <FarmhandReports query={reports} rows={reportRows} state={state} config={config}
        grant={grant} onGrant={permit === undefined && state.grants.length > 1
          ? (grant) => setSelection({ vault: state.address, grant }) : undefined}
        changePage={onPage} onProof={setProof}
        walletSession={walletSession} payloadSessionAddress={reportSessionAddress} onSignIn={openSignInModal} />
      {permit === undefined && (
        <p className="small muted" style={{ marginTop: "12px" }}>
          Only ERC-20 token activity and vault actions appear here.
          {inboundTransfersPartial && " Inbound token transfer history is incomplete."}
        </p>
      )}
      {proof && <ReportProofDialog row={proof} onClose={closeProof} />}
      {open && text && (
        <Modal
          title={text.title}
          onClose={close}
          footer={
            <button type="button" className="btn btn-primary" onClick={close}>
              Close
            </button>
          }
        >
          <div className="ws-inspector-head">
            <Status label={text.label} kind={text.kind} />
            <span className="ws-inspector-time">
              Block {open.blockNumber?.toString() ?? "pending"}
            </span>
          </div>
          <section className="ws-proposal-card">
            <span className="eyebrow">WHAT HAPPENED</span>
            <p>{text.summary}</p>
          </section>
          <details className="ws-record-details">
            <summary>Read the fine print · exact contract event</summary>
            <Kv
              rows={[
                ["Event", open.kind],
                ...Object.entries(open.args).map(([k, v]): [string, ReactNode] => [
                  k,
                  <span key={k} className="mono break">{argText(v)}</span>,
                ]),
              ]}
            />
          </details>
          <Kv
            rows={[
              ["Block", open.blockNumber?.toString() ?? "pending"],
              [
                "Transaction",
                tx ? (
                  <a className="mono break" href={tx} target="_blank" rel="noreferrer">
                    {open.transactionHash}
                  </a>
                ) : (
                  <span className="mono break">{open.transactionHash ?? "unknown"}</span>
                ),
              ],
            ]}
          />
        </Modal>
      )}
    </>
  );
}
