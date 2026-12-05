"use client";

import Link from "next/link";
import type { Address } from "viem";
import { vaultHref } from "@/components/FarmContext";
import { Icon } from "@/components/icons";
import { usePendingRequests } from "@/components/PendingRequestsContext";
import type { RequestsBadgeSummary } from "@/lib/indexer/proposals";

export type AgentsSectionId = "hub" | "pair" | "templates" | "inbox" | "ready-made";

export interface AgentsSubnavProps {
  active: AgentsSectionId;
  vault?: Address;
  chainId?: number;
  chainName?: string;
  /** Optional explicit requests badge summary for pure rendering and unit tests. */
  requestsBadge?: RequestsBadgeSummary;
}

export interface AgentsSubnavItem {
  readonly id: Exclude<AgentsSectionId, "pair">;
  readonly label: string;
  readonly href: string;
  readonly icon: string;
}

/** Canonical 4 tabs under Agents: Overview, Set up, Requests, Ready-made. Pairing lives on its own route when opened from an agent link. */
export function buildAgentsSubnavItems(vault?: Address): readonly AgentsSubnavItem[] {
  return [
    { id: "hub", label: "Overview", href: vaultHref("/agents", vault), icon: "farmer" },
    { id: "templates", label: "Set up", href: vaultHref("/agents/templates", vault), icon: "book" },
    { id: "inbox", label: "Requests", href: vaultHref("/inbox", vault), icon: "journal" },
    { id: "ready-made", label: "Ready-made", href: vaultHref("/farmhands", vault), icon: "sprout" },
  ];
}

/**
 * Shared sub-navigation across the Agents family: Overview, Set up, Requests (with count badge), and Ready-made.
 */
export function AgentsSubnav({ active, vault, requestsBadge }: AgentsSubnavProps) {
  const { summary: liveSummary } = usePendingRequests();
  const badge = requestsBadge ?? liveSummary;
  const items = buildAgentsSubnavItems(vault);

  return (
    <nav className="ff-agents-subnav" aria-label="Agent sections">
      {items.map((item) => {
        const isCurrent = item.id === active;
        const showCount = item.id === "inbox" && badge.kind === "count";
        const showGated = item.id === "inbox" && badge.kind === "sign-in-required";
        return (
          <Link
            key={item.id}
            href={item.href}
            className={`ff-agents-subnav-link${isCurrent ? " is-active" : ""}`}
            aria-current={isCurrent ? "page" : undefined}
          >
            <Icon name={item.icon} />
            <span>{item.label}</span>
            {showCount && (
              <span
                className="ff-subnav-requests-pill ff-subnav-requests-pill--count"
                data-subnav-requests="count"
              >
                {badge.label}
              </span>
            )}
            {showGated && (
              <span
                className="ff-subnav-requests-pill ff-subnav-requests-pill--gated"
                data-subnav-requests="gated"
              >
                Sign in
              </span>
            )}
          </Link>
        );
      })}
    </nav>
  );
}
