"use client";

import "@/styles/plan.css";
import { Icon } from "@/components/icons";
import { shortAddress } from "@/lib/format";
import type { TradeToastItem } from "@/lib/tradeToast";

export interface TradeToastStackProps {
  items: readonly TradeToastItem[];
  onDismiss: (id: string) => void;
}

/**
 * Polite live region showing client-only on-chain trade notifications as heartbeat latestExecution advances.
 * Always keeps its container mounted so assistive technologies announce newly added toasts.
 */
export function TradeToastStack({ items, onDismiss }: TradeToastStackProps) {
  return (
    <div
      className="vault-toast-stack"
      role="region"
      aria-label="Trade notifications"
      aria-live="polite"
      aria-atomic="false"
    >
      {items.map((item) => (
        <article
          key={item.id}
          className="vault-toast"
          role="status"
          data-tx-hash={item.txHash}
        >
          <div className="vault-toast-head">
            <span className="vault-toast-kicker">
              <Icon name="sprout" /> On-chain trade · Block {item.block}
            </span>
            <button
              type="button"
              className="vault-toast-dismiss"
              aria-label="Dismiss trade notification"
              onClick={() => onDismiss(item.id)}
            >
              Dismiss
            </button>
          </div>
          <p className="vault-toast-body">{item.sentence}</p>
          <div className="vault-toast-foot">
            {item.explorerUrl ? (
              <a
                className="text-link small"
                href={item.explorerUrl}
                target="_blank"
                rel="noreferrer"
              >
                View on {item.explorerLabel} ↗
              </a>
            ) : (
              <span className="small mono muted">{shortAddress(item.txHash)}</span>
            )}
          </div>
        </article>
      ))}
    </div>
  );
}
