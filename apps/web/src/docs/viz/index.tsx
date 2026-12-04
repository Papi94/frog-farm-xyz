"use client";

import type { ComponentType } from "react";
import { PermitCardViz } from "./PermitCardViz";
import { PriceCheckViz } from "./PriceCheckViz";
import { RangeOrderViz } from "./RangeOrderViz";
import { RateWindowViz } from "./RateWindowViz";
import { ResultsVsHoldingViz } from "./ResultsVsHoldingViz";
import { RosterBriefView, RosterFullView } from "./RosterCards";
import { TradeJourneyViz } from "./TradeJourneyViz";

export const VIZ_IDS = [
  "trade-journey",
  "price-check",
  "permit-card",
  "rate-window",
  "range-orders",
  "results-vs-holding",
  "roster-full",
  "roster-brief",
] as const;

export type VizId = (typeof VIZ_IDS)[number];

const VIZ_REGISTRY: Record<VizId, ComponentType> = {
  "trade-journey": TradeJourneyViz,
  "price-check": PriceCheckViz,
  "permit-card": PermitCardViz,
  "rate-window": RateWindowViz,
  "range-orders": RangeOrderViz,
  "results-vs-holding": ResultsVsHoldingViz,
  "roster-full": RosterFullView,
  "roster-brief": RosterBriefView,
};

export function isKnownVizId(id: string): id is VizId {
  return Object.prototype.hasOwnProperty.call(VIZ_REGISTRY, id);
}

/** Allowlisted visualization mount. Unknown ids render nothing. */
export function DocViz({ id }: { id: string }) {
  if (!isKnownVizId(id)) return null;
  const Component = VIZ_REGISTRY[id];
  return <Component />;
}
