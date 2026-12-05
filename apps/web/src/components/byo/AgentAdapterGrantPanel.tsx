"use client";

import { Kv, Notice, Status } from "@/components/ui";
import type { ChainConfig } from "@/config/chains";
import type { AgentAdapterGrantReview } from "@/lib/byo/agentAdapterGrant";
import type { GrantFields } from "@/lib/byo/bundle";
import { AddressText } from "@/components/ui";
import { adapterRiskLine, adapterTierDisplay } from "./adapterView";
import { formatGrantEndDate } from "./byoView";

/**
 * Extra rows on a permission request that names an adapter the agent built: the tier, the risk line for this
 * permission's own budget, the exact routes it may use, and the default limits Frog Farm applied.
 */
export function AgentAdapterGrantPanel({
  config,
  review,
  grant,
  inputDecimals,
}: {
  config: ChainConfig;
  review: AgentAdapterGrantReview;
  grant: GrantFields;
  inputDecimals: number;
}) {
  const tier = adapterTierDisplay(review.report.tier);
  const pair = review.risk.pairs[0];
  const line = adapterRiskLine({
    ...review.risk,
    budgets: pair ? [{ token: grant.tokenIn, symbol: pair.inSymbol, decimals: inputDecimals, remaining: grant.totalBudget }] : [],
    grantCount: 1,
  });
  const failed = review.report.checks.filter((check) => check.status !== "pass" && check.id !== "trade-test");
  return (
    <div className="stack" data-agent-adapter-grant data-adapter-tier={review.report.tier}>
      <Notice kind="warning">
        <strong>Frog Farm has not reviewed this adapter.</strong> Your agent built it and you turned it on. It passed every check
        your browser ran just now. Careful limits are set by default. You can raise them up to what your agent asked for, and
        the end never goes past 7 days.
      </Notice>
      <div className="hire-contract-box" data-adapter-risk-line>
        <span className="fh-qa-kicker">WHAT THE ADAPTER CAN DO</span>
        <p className="hire-contract-sentence">{line}</p>
      </div>
      <div>
        <div className="byo-row-head">
          <span className="fh-qa-kicker">ADAPTER</span>
          <Status label={tier.label} kind={tier.kind} />
        </div>
        <Kv
          rows={[
            ["Adapter", <AddressText key="a" config={config} address={review.report.adapter} />],
            ["Codehash now", <span key="c" className="mono break">{review.report.liveCodehash ?? "No code"}</span>],
            ["Checks", failed.length ? `${failed.length} not passed` : "Code, source, proxy, owner controls and swap function all pass"],
            ["Latest end allowed", formatGrantEndDate(review.expiryCap)],
          ]}
        />
      </div>
      <div>
        <span className="fh-qa-kicker">EXACT ROUTES IT MAY USE</span>
        <Kv
          rows={review.routes.map((route) => [
            route.label ?? "Route bytes",
            <span key={route.hash} className="mono break">
              {route.label ? `hash ${route.hash}` : `${route.bytes} · hash ${route.hash}`}
            </span>,
          ])}
        />
        <p className="small muted">Your agent listed these exact routes when it asked to add the adapter. The vault allows only these.</p>
      </div>
    </div>
  );
}
