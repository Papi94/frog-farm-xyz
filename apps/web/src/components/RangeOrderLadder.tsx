"use client";

import { useState } from "react";
import { art } from "@/art/manifest";
import { formatDuration } from "@/lib/format";
import {
  distanceFromMarketPct,
  fmtSignedUsd,
  fmtUsdExact,
  formatOrderJournalLine,
  type RangeOrderHookAdapter,
  type RangeOrderView,
} from "@/lib/rangeOrders";
import { Icon } from "./icons";
import { SpotArt } from "./SpotArt";
import { Modal, Status } from "./ui";

export interface RangeOrderLadderProps {
  adapter: RangeOrderHookAdapter;
  marketSymbol?: string;
  marketPriceUsd: number;
  previewNotice?: string;
}

/**
 * Physical in-world price ladder showing live Weathervane range orders as staked fence rows
 * above and below the market price. Reads exclusively from the typed RangeOrderHookAdapter.
 */
export function RangeOrderLadder({
  adapter,
  marketSymbol = "ETH",
  marketPriceUsd,
  previewNotice,
}: RangeOrderLadderProps) {
  const [selected, setSelected] = useState<RangeOrderView | null>(null);
  const [cancelledIds, setCancelledIds] = useState<string[]>([]);

  const visibleOrders = adapter.orders.map((o) =>
    cancelledIds.includes(o.id) ? { ...o, status: "cancelled" as const } : o,
  );
  const sells = visibleOrders.filter((o) => o.side === "sell").sort((a, b) => b.lowerPriceUsd - a.lowerPriceUsd);
  const buys = visibleOrders.filter((o) => o.side === "buy").sort((a, b) => b.upperPriceUsd - a.upperPriceUsd);

  const handleCancel = (order: RangeOrderView) => {
    adapter.onCancelOrder?.(order);
    setCancelledIds((prev) => (prev.includes(order.id) ? prev : [...prev, order.id]));
    setSelected((cur) => (cur?.id === order.id ? { ...cur, status: "cancelled" } : cur));
  };

  return (
    <section className="ro-stage" aria-label="Range order field ladder">
      {previewNotice && (
        <div className="ro-preview-ribbon" role="note">
          <Icon name="eye" /> {previewNotice}
        </div>
      )}

      <div className="ro-grid">
        {/* Left: Weathervane Pepe beside the physical price-level fence ladder */}
        <div className="ro-ladder-card">
          <header className="ro-ladder-head">
            <div className="ro-ladder-pepe">
              <SpotArt asset={art.weathervane} className="ro-pepe-art" />
              <div>
                <span className="barn-kicker">WEATHERVANE · RANGE ORDERS</span>
                <h2>{marketSymbol} price fence</h2>
                <p className="small muted">
                  Orders sit as staked rows above and below the market price and earn pool fees as they fill.
                </p>
              </div>
            </div>
            <div className="ro-market-badge">
              <small>Live Chainlink price</small>
              <strong>${marketPriceUsd.toLocaleString("en-US")}</strong>
            </div>
          </header>

          <div className="ro-ladder-rails" role="list" aria-label="Active range orders by price level">
            {sells.map((order) => (
              <OrderFenceRow key={order.id} order={order} onSelect={() => setSelected(order)} />
            ))}

            <div className="ro-market-divider" role="separator">
              <span className="ro-market-dot" aria-hidden="true" />
              <strong>Market price · ${marketPriceUsd.toLocaleString("en-US")}</strong>
              <small>Sells trim above · Buys catch dips below</small>
            </div>

            {buys.map((order) => (
              <OrderFenceRow key={order.id} order={order} onSelect={() => setSelected(order)} />
            ))}

            {visibleOrders.length === 0 && (
              <p className="muted small">No range orders open right now. Your tokens remain safely in your vault.</p>
            )}
          </div>
        </div>

        {/* Right: P&L split card + plain-language order journal */}
        <aside className="ro-side-stack">
          <section className="ro-pnl-card" aria-label="Farmhand result split">
            <span className="barn-kicker">HOW WEATHERVANE IS DOING</span>
            <h3>Result split vs holding</h3>
            <dl className="ro-pnl-grid">
              <div>
                <dt>Fees earned</dt>
                <dd className="ro-pnl-pos">{fmtSignedUsd(adapter.pnl.feesEarnedUsd)}</dd>
              </div>
              <div>
                <dt>Price effect</dt>
                <dd className={adapter.pnl.priceEffectUsd >= 0 ? "ro-pnl-pos" : "ro-pnl-neg"}>
                  {fmtSignedUsd(adapter.pnl.priceEffectUsd)}
                </dd>
              </div>
              <div className="ro-pnl-total">
                <dt>Net vs just holding</dt>
                <dd className={adapter.pnl.vsHoldingUsd >= 0 ? "ro-pnl-pos" : "ro-pnl-neg"}>
                  {fmtSignedUsd(adapter.pnl.vsHoldingUsd)}
                </dd>
              </div>
            </dl>
            <p className="small muted">
              Across {adapter.pnl.ordersFilledCount} filled {adapter.pnl.ordersFilledCount === 1 ? "order" : "orders"}. Proceeds and fees settle straight into your vault.
            </p>
          </section>

          <section className="ro-journal-card" aria-label="Range order journal">
            <span className="barn-kicker">ORDER JOURNAL</span>
            <h3>What it did and why</h3>
            <ul className="ro-journal-list">
              {adapter.journal.map((entry) => (
                <li key={entry.id}>
                  <p>{formatOrderJournalLine(entry)}</p>
                  <small className="muted">{entry.timestampLabel}</small>
                </li>
              ))}
            </ul>
          </section>
        </aside>
      </div>

      {selected && (
        <Modal
          title={`${selected.side === "buy" ? "Buy" : "Sell"} order · ${selected.assetSymbol}`}
          onClose={() => setSelected(null)}
        >
          <div className="stack">
            <div className="read-permit-badges">
              <Status
                label={
                  selected.status === "filling"
                    ? `Filling · ${selected.filledPct}%`
                    : selected.status === "cancelled"
                      ? "Cancelled"
                      : selected.status === "filled"
                        ? "Filled"
                        : "Open"
                }
                kind={selected.status === "cancelled" ? "danger" : selected.status === "filling" || selected.status === "filled" ? "success" : "info"}
              />
              <Status label={selected.venue === "uniswap-v4" ? "Uniswap v4 · no hooks" : "Uniswap v3"} kind="neutral" />
            </div>

            <dl className="kv">
              <div>
                <dt>Price band</dt>
                <dd>
                  ${selected.lowerPriceUsd.toLocaleString("en-US")} to ${selected.upperPriceUsd.toLocaleString("en-US")}
                </dd>
              </div>
              <div>
                <dt>Amount posted</dt>
                <dd>{selected.amountLabel}</dd>
              </div>
              <div>
                <dt>Filled</dt>
                <dd>{selected.filledPct}%</dd>
              </div>
              <div>
                <dt>Fees earned</dt>
                <dd>{fmtUsdExact(selected.feesEarnedUsd)}</dd>
              </div>
              <div>
                <dt>Time left</dt>
                <dd>{selected.status === "cancelled" ? "Closed" : formatDuration(selected.timeLeftSeconds)}</dd>
              </div>
              <div>
                <dt>Proceeds destination</dt>
                <dd>Your vault only</dd>
              </div>
            </dl>

            <div className="ro-modal-fill-bar" aria-label={`${selected.filledPct}% filled`}>
              <span style={{ width: `${Math.min(100, Math.max(0, selected.filledPct))}%` }} />
            </div>

            {adapter.canCancel && selected.status !== "cancelled" && selected.status !== "filled" && (
              <div className="actions">
                <button type="button" className="btn btn-danger" onClick={() => handleCancel(selected)}>
                  <Icon name="gate" /> Cancel order and return funds to vault
                </button>
              </div>
            )}
          </div>
        </Modal>
      )}
    </section>
  );
}

function OrderFenceRow({ order, onSelect }: { order: RangeOrderView; onSelect: () => void }) {
  const distPct = distanceFromMarketPct(order);
  const cancelled = order.status === "cancelled";
  return (
    <button
      type="button"
      className={`ro-fence-row ro-fence-${order.side} ${cancelled ? "is-cancelled" : ""}`}
      onClick={onSelect}
    >
      <div className="ro-fence-top">
        <span className="ro-side-tag">{order.side === "buy" ? "Buy dip" : "Trim high"}</span>
        <strong className="ro-band-price">
          ${order.lowerPriceUsd.toLocaleString("en-US")} to ${order.upperPriceUsd.toLocaleString("en-US")}
        </strong>
        <span className="ro-dist-chip">
          {cancelled ? "Cancelled" : distPct === 0 ? "In band" : `${distPct.toFixed(1)}% away`}
        </span>
      </div>

      <div className="ro-fill-track" aria-hidden="true">
        <span className="ro-fill-progress" style={{ width: `${Math.min(100, Math.max(0, order.filledPct))}%` }} />
      </div>

      <div className="ro-fence-meta">
        <span><strong>{order.amountLabel}</strong> · {order.filledPct}% filled</span>
        <span>Fees {fmtUsdExact(order.feesEarnedUsd)}</span>
        <span>{cancelled ? "Funds returned" : `${formatDuration(order.timeLeftSeconds)} left`}</span>
      </div>
    </button>
  );
}
