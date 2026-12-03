"use client";

import { useState } from "react";
import type { Address } from "viem";
import type { ChainConfig } from "@/config/chains";
import { describeActivity } from "@/lib/activityText";
import type { ActivityItem, VaultState } from "@/lib/chainReads";
import { tokenMeta } from "@/lib/tokens";
import { Icon } from "./icons";
import { EmptyState, explorerUrl, Kv, Modal, Status } from "./ui";

function argText(value: unknown): string {
  if (Array.isArray(value)) return value.map(argText).join(", ");
  return String(value);
}

/** Vault events as journal rows; each opens an inspector with the exact event arguments. */
export function ActivityList({ items, state, config, demo }: { items: ActivityItem[]; state?: VaultState; config: ChainConfig; demo: boolean }) {
  const [open, setOpen] = useState<ActivityItem | null>(null);
  const meta = (t: Address) => tokenMeta(state, t, config);
  if (items.length === 0) {
    return (
      <EmptyState
        eyebrow="The journal is quiet"
        title="No entries in this patch."
        description="No vault events match in the scanned block range. Try another event type."
      />
    );
  }
  const text = open ? describeActivity(open, meta) : undefined;
  const tx = open?.transactionHash && !demo ? explorerUrl(config, "tx", open.transactionHash) : undefined;
  return (
    <>
      <div className="ws-activity-list">
        {items.map((a, i) => {
          const t = describeActivity(a, meta);
          return (
            <button key={`${a.transactionHash}-${a.logIndex}-${i}`} type="button" className="ws-activity-row" onClick={() => setOpen(a)}>
              <span className={`ws-event-icon ws-event-${t.kind}`}>
                <Icon name={t.icon} />
              </span>
              <span className="ws-event-main">
                <span className="ws-event-title">{t.title}</span>
                <span className="ws-event-summary">{t.summary}</span>
                <span className="ws-event-source">
                  {a.kind} · on-chain event{demo ? " · demo data" : ""}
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
          );
        })}
      </div>
      {open && text && (
        <Modal
          title={text.title}
          onClose={() => setOpen(null)}
          footer={
            <button type="button" className="btn btn-primary" onClick={() => setOpen(null)}>
              Close journal entry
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
