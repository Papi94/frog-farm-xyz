"use client";

import type { ReactNode } from "react";
import type { ChainConfig } from "@/config/chains";
import { adapterLabel } from "@/lib/adapters";
import type { GrantView, VaultState } from "@/lib/chainReads";
import { formatDuration, formatRelative, formatUtc } from "@/lib/format";
import { defaultFarmhandEligibility, grantStatus } from "@/lib/policy";
import { amountText, tokenMeta } from "@/lib/tokens";
import { AddressText, BudgetMeter, ExecutionsMeter, Kv, Status, TokenPair, type StatusKind } from "./ui";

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
}: {
  grant: GrantView;
  state: VaultState;
  config: ChainConfig;
  footer?: ReactNode;
  adapterName?: string;
}) {
  const tIn = tokenMeta(state, g.tokenIn, config);
  const tOut = tokenMeta(state, g.tokenOut, config);
  const status = grantStatus(g, state.nowSeconds);
  const cfgIn = state.tokens.find((t) => t.address.toLowerCase() === g.tokenIn.toLowerCase())?.config;
  const cfgOut = state.tokens.find((t) => t.address.toLowerCase() === g.tokenOut.toLowerCase())?.config;
  const eligibility = defaultFarmhandEligibility([
    { label: tIn.symbol, config: cfgIn },
    { label: tOut.symbol, config: cfgOut },
  ]);
  const adapterEnabled = state.adapters.some((a) => a.enabled && a.address.toLowerCase() === g.adapter.toLowerCase());
  return (
    <article className="card ws-grant-card">
      <div className="ws-grant-heading">
        <div>
          <span className="eyebrow">TOKEN DIRECTION</span>
          <TokenPair from={tIn.symbol} to={tOut.symbol} />
        </div>
        <Status {...STATUS[status]} />
      </div>
      <code className="ws-id">Grant #{g.id.toString()}</code>
      <div className="ws-grant-meter">
        <BudgetMeter used={g.spent} limit={g.totalBudget} decimals={tIn.decimals} symbol={tIn.symbol} label="Cumulative spend on this grant" />
        <ExecutionsMeter
          remaining={g.remaining}
          max={g.maxExecutionsPerWindow}
          windowSeconds={g.windowSeconds}
          windowResetsAt={g.windowResetsAt}
          nowSeconds={state.nowSeconds}
          inactive={status === "active" ? (adapterEnabled ? undefined : "Adapter disabled: no executions until it is enabled") : `Grant ${status}: no further executions`}
        />
      </div>
      <Kv
        rows={[
          ["Operator", <AddressText key="o" config={config} address={g.operator} />],
          ["Adapter", <span key="a">{adapterName ?? adapterLabel(config, g.adapter)} <AddressText config={config} address={g.adapter} /></span>],
          ["Per-trade cap", amountText(g.maxAmountPerTrade, tIn)],
          ["Total budget", amountText(g.totalBudget, tIn)],
          ["Spent", amountText(g.spent, tIn)],
          ["Rate limit", `${g.maxExecutionsPerWindow} per ${formatDuration(g.windowSeconds)} window`],
          ["Expiry (UTC)", `${formatUtc(g.expiry)} (${formatRelative(g.expiry, state.nowSeconds)})`],
          ["Output recipient", "This vault (enforced by the adapter and the vault)"],
          ["Default Farmhand", eligibility.eligible ? "Eligible" : `Will refuse: ${eligibility.reasons.join(" ")}`],
        ]}
      />
      {footer && <div className="ws-grant-footer">{footer}</div>}
    </article>
  );
}
