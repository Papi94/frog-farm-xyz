"use client";

import type { ReactNode } from "react";
import type { ChainConfig } from "@/config/chains";
import { adapterLabel } from "@/lib/adapters";
import type { GrantView, VaultState } from "@/lib/chainReads";
import { formatDuration, formatRelative, formatUtc, shortAddress } from "@/lib/format";
import { grantPermitProtection } from "@/lib/permit";
import { defaultFarmhandEligibility, grantStatus } from "@/lib/policy";
import { amountText, tokenMeta } from "@/lib/tokens";
import { GrantPermit, rateWindowNote } from "./GrantPermit";
import { PermitStamp } from "./PermitStamp";
import { AddressText, Kv, Status, TokenPair, type StatusKind } from "./ui";

const STATUS: Record<ReturnType<typeof grantStatus>, { label: string; kind: StatusKind }> = {
  active: { label: "Active", kind: "success" },
  revoked: { label: "Revoked", kind: "danger" },
  expired: { label: "Expired", kind: "warning" },
};

export function grantStatusInfo(g: GrantView, nowSeconds: bigint) {
  return STATUS[grantStatus(g, nowSeconds)];
}


/** One on-chain grant with its spend meter, rate-limit meter from executionsRemaining, and full limits. */
export function GrantCard({
  grant: g,
  state,
  config,
  footer,
  adapterName,
  selected,
  owner,
  venueNote,
}: {
  grant: GrantView;
  state: VaultState;
  config: ChainConfig;
  footer?: ReactNode;
  adapterName?: string;
  selected?: boolean;
  /** The agent this permission belongs to. With it, the card leads with the agent's name, not the grant number. */
  owner?: { name: string; role?: "buy" | "sell" };
  /** What the trading venue behind this permission's adapter is, in one line, such as the Hedera demo swap. */
  venueNote?: string;
}) {
  const tIn = tokenMeta(state, g.tokenIn, config);
  const tOut = tokenMeta(state, g.tokenOut, config);
  const status = grantStatus(g, state.nowSeconds);
  const cfgIn = state.tokens.find((t) => t.address.toLowerCase() === g.tokenIn.toLowerCase())?.config;
  const cfgOut = state.tokens.find((t) => t.address.toLowerCase() === g.tokenOut.toLowerCase())?.config;
  const eligibility = defaultFarmhandEligibility(
    [
      { label: tIn.symbol, config: cfgIn },
      { label: tOut.symbol, config: cfgOut },
    ],
    undefined,
    { chainId: config.id, adapter: g.adapter, guardedAdapters: config.guardedAdapters },
  );
  const checkOffBadge: { label: string; kind: StatusKind } | undefined =
    eligibility.checkOff === "oracle-check-required"
      ? { label: "Price check required", kind: "danger" }
      : eligibility.checkOff === "unbounded-price"
        ? config.testnet
          ? { label: "Testnet only", kind: "warning" }
          : { label: "No on-chain price bound", kind: "danger" }
        : eligibility.checkOff === "guard-twap" || grantPermitProtection(g, state).kind === "unprotected"
          ? { label: "Price check off", kind: "neutral" }
          : undefined;
  const defaultFarmhandSummary = !eligibility.eligible
    ? eligibility.checkOff === "oracle-check-required" || eligibility.checkOff === "unbounded-price"
      ? `Blocked: ${eligibility.reasons.join(" ")}`
      : `Will refuse: ${eligibility.reasons.join(" ")}`
    : eligibility.checkOff === "unbounded-price"
      ? `Testnet only: ${eligibility.notes.join(" ")}`
      : eligibility.checkOff === "guard-twap"
        ? `Eligible · ${eligibility.notes.join(" ")}`
        : "Eligible";
  const retired = status !== "active";
  return (
    <article
      className="card ws-grant-card read-permit"
      data-selected={selected || undefined}
      data-retired={retired || undefined}
      data-check-off={eligibility.checkOff}
      aria-label={owner ? `${owner.name} ${owner.role ? `${owner.role} ` : ""}limits` : `Grant #${g.id}`}
    >
      <div className="ws-grant-heading">
        <div>
          <PermitStamp>
            {owner ? `${owner.name} · ${owner.role ? `${owner.role} ` : ""}limits` : `Grant #${g.id.toString()}`}
          </PermitStamp>
          <TokenPair from={tIn.symbol} to={tOut.symbol} />
        </div>
        <div className="read-permit-badges">
          <Status {...STATUS[status]} />
          {checkOffBadge && <Status {...checkOffBadge} />}
        </div>
      </div>
      <GrantPermit grant={g} state={state} config={config} plainLimits={Boolean(owner)} />
      {venueNote && <p className="small muted">{venueNote}</p>}
      {/* Collapsed by default: the plain limits and meters above already show cap, budget, pace and end date. */}
      <details className="read-permit-details">
        <summary>
          Grant details · #{g.id.toString()} · operator <span className="mono">{shortAddress(g.operator)}</span> ·{" "}
          {adapterName ?? adapterLabel(config, g.adapter)}
        </summary>
        <Kv
          rows={[
            ...(owner ? [["Grant", `#${g.id.toString()}`] as [string, ReactNode]] : []),
            ["Operator", <AddressText key="o" config={config} address={g.operator} />],
            ["Adapter", <span key="a">{adapterName ?? adapterLabel(config, g.adapter)} <AddressText config={config} address={g.adapter} /></span>],
            ["Per-trade cap", amountText(g.maxAmountPerTrade, tIn)],
            ["Total budget", amountText(g.totalBudget, tIn)],
            ["Spent", amountText(g.spent, tIn)],
            ["Rate limit", owner ? rateWindowNote(g) : `${g.maxExecutionsPerWindow} per ${formatDuration(g.windowSeconds)} window`],
            ["Expiry UTC", `${formatUtc(g.expiry)} · ${formatRelative(g.expiry, state.nowSeconds)}`],
            ["Output recipient", "This vault, enforced by both the adapter and the vault"],
            ["Default Farmhand", defaultFarmhandSummary],
          ]}
        />
      </details>
      {footer && <div className="ws-grant-footer">{footer}</div>}
    </article>
  );
}
