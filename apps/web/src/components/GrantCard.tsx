"use client";

import type { ReactNode } from "react";
import type { ChainConfig } from "@/config/chains";
import { adapterLabel } from "@/lib/adapters";
import type { GrantView, VaultState } from "@/lib/chainReads";
import { formatDuration, formatRelative, formatUtc } from "@/lib/format";
import { grantPermitProtection } from "@/lib/permit";
import { defaultFarmhandEligibility, grantStatus } from "@/lib/policy";
import { amountText, tokenMeta } from "@/lib/tokens";
import { GrantPermit } from "./GrantPermit";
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
}: {
  grant: GrantView;
  state: VaultState;
  config: ChainConfig;
  footer?: ReactNode;
  adapterName?: string;
  selected?: boolean;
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
      aria-label={`Grant #${g.id}`}
    >
      <div className="ws-grant-heading">
        <div>
          <PermitStamp>Grant #{g.id.toString()}</PermitStamp>
          <TokenPair from={tIn.symbol} to={tOut.symbol} />
        </div>
        <div className="read-permit-badges">
          <Status {...STATUS[status]} />
          {checkOffBadge && <Status {...checkOffBadge} />}
        </div>
      </div>
      <GrantPermit grant={g} state={state} config={config} />
      <details className="read-permit-details">
        <summary>Grant details</summary>
        <Kv
          rows={[
            ["Operator", <AddressText key="o" config={config} address={g.operator} />],
            ["Adapter", <span key="a">{adapterName ?? adapterLabel(config, g.adapter)} <AddressText config={config} address={g.adapter} /></span>],
            ["Per-trade cap", amountText(g.maxAmountPerTrade, tIn)],
            ["Total budget", amountText(g.totalBudget, tIn)],
            ["Spent", amountText(g.spent, tIn)],
            ["Rate limit", `${g.maxExecutionsPerWindow} per ${formatDuration(g.windowSeconds)} window`],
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
