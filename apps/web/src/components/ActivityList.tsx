"use client";

import { useCallback, useState } from "react";
import type { Address } from "viem";
import type { ChainConfig } from "@/config/chains";
import type { PageRequest } from "@/lib/reports/indexer";
import { executionMatches } from "@/lib/reports/presentation";
import type { ReportRow } from "@/lib/reports/stream";
import { useReports } from "@/lib/reports/useReports";
import { describeActivity } from "@/lib/activityText";
import type { ActivityItem, VaultState } from "@/lib/chainReads";
import { tokenMeta } from "@/lib/tokens";
import { FarmhandReports, ReportEntry, ReportProofDialog } from "./FarmhandReports";
import { Icon } from "./icons";
import { EmptyState, explorerUrl, Kv, Modal, Status } from "./ui";

function argText(value: unknown): string {
  if (Array.isArray(value)) return value.map(argText).join(", ");
  return String(value);
}

/** Vault events as journal rows; each opens an inspector with the exact event arguments. */
export function ActivityList({ items, chainItems, state, config, permit, inboundTransfersPartial }: {
  items: ActivityItem[]; chainItems: ActivityItem[]; state: VaultState; config: ChainConfig; permit?: bigint; inboundTransfersPartial?: boolean;
}) {
  const [open, setOpen] = useState<ActivityItem | null>(null);
  const [proof, setProof] = useState<ReportRow | null>(null);
  const [selection, setSelection] = useState<{ vault: Address; grant: bigint; page?: PageRequest }>();
  const selected = selection?.vault === state.address ? selection : undefined;
  const grant = permit ?? selected?.grant ?? state.grants.find((item) => !item.revoked)?.id ?? state.grants[0]?.id;
  const page = selected?.grant === grant ? selected?.page : undefined;
  const reports = useReports(config, state, chainItems, grant, page);
  const reportRows = reports.isError ? [] : reports.data?.rows ?? [];
  const executionNotes = reportRows.map((row) => ({ row, event: items.find((event) => executionMatches(row, event)) }));
  const close = useCallback(() => setOpen(null), []);
  const closeProof = useCallback(() => setProof(null), []);
  const meta = (t: Address) => tokenMeta(state, t, config);
  const onPage = (page?: PageRequest) => {
    if (grant !== undefined) setSelection({ vault: state.address, grant, page });
  };
  const text = open ? describeActivity(open, meta) : undefined;
  const tx = open?.transactionHash ? explorerUrl(config, "tx", open.transactionHash) : undefined;
  return (
    <>
      <FarmhandReports query={reports} rows={reportRows} state={state} config={config}
        grant={grant} onGrant={permit === undefined && state.grants.length > 1
          ? (grant) => setSelection({ vault: state.address, grant }) : undefined}
        changePage={onPage} onProof={setProof} />
      {permit === undefined && (
        <p className="small muted">
          Native currency deposits are not listed.
          {inboundTransfersPartial && " Inbound token transfer history is incomplete."}
        </p>
      )}
      {items.length ? <section className="vault-ledger" aria-label="On-chain activity">
        <header className="vault-ledger-rail">
          <h2><Icon name="journal" /> On-chain events</h2>
          <span>Newest first</span>
        </header>
        <ol className="vault-ledger-events" role="list">
          {items.map((a, i) => {
            const t = describeActivity(a, meta);
            const notes = executionNotes.filter(({ event }) => event === a);
            return (
              <li key={`${a.transactionHash}-${a.logIndex}-${i}`}>
                <button type="button" className="ws-activity-row" onClick={() => setOpen(a)}>
                  <span className={`ws-event-icon ws-event-${t.kind}`}>
                    <Icon name={t.icon} />
                  </span>
                  <span className="ws-event-main">
                    <span className="ws-event-title">{t.title}</span>
                    <span className="ws-event-summary">{t.summary}</span>
                    <span className="ws-event-source">
                      {a.kind}
                    </span>
                  </span>
                  <span className="ws-event-status">
                    <Status label={t.label} kind={t.kind} />
                    <span>Block {a.blockNumber?.toString() ?? "pending"}</span>
                  </span>
                  <span className="ws-event-open" aria-hidden="true">
                    <Icon name="chevron" />
                  </span>
                </button>
                {notes.map(({ row }) => <div key={row.record?.signature} className="report-execution">
                  <ReportEntry row={row} rows={reportRows} state={state} config={config} onProof={() => setProof(row)} />
                </div>)}
              </li>
            );
          })}
        </ol>
      </section> : <EmptyState title="No matching events" description="Try another event type or search." />}
      {proof && <ReportProofDialog row={proof} onClose={closeProof} />}
      {open && text && (
        <Modal
          title={text.title}
          onClose={close}
          footer={
            <button type="button" className="btn btn-primary" onClick={close}>
              Close activity entry
            </button>
          }
        >
          <div className="ws-inspector-head">
            <Status label={text.label} kind={text.kind} />
            <span className="ws-inspector-time">
              {open.kind} · block {open.blockNumber?.toString() ?? "pending"}
            </span>
          </div>
          <section className="ws-proposal-card">
            <span className="eyebrow">WHAT HAPPENED</span>
            <p>{text.summary}</p>
          </section>
          <details className="ws-record-details" open>
            <summary>Exact event arguments</summary>
            <Kv rows={Object.entries(open.args).map(([k, v]) => [k, <span key={k} className="mono break">{argText(v)}</span>])} />
          </details>
          <Kv
            rows={[
              ["Event", open.kind],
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
