"use client";

import type { ComponentType } from "react";
import { PermissionCardViz } from "./PermissionCardViz";
import { PriceCheckViz } from "./PriceCheckViz";
import { RosterBriefView, RosterFullView, TermsTableView } from "./RosterCards";
import { TradeJourneyViz } from "./TradeJourneyViz";

export const VIZ_IDS = [
  "trade-journey",
  "price-check",
  "permission-card",
  "roster-full",
  "roster-brief",
  "terms-table",
] as const;

export type VizId = (typeof VIZ_IDS)[number];

const VIZ_REGISTRY: Record<VizId, ComponentType> = {
  "trade-journey": TradeJourneyViz,
  "price-check": PriceCheckViz,
  "permission-card": PermissionCardViz,
  "roster-full": RosterFullView,
  "roster-brief": RosterBriefView,
  "terms-table": TermsTableView,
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
