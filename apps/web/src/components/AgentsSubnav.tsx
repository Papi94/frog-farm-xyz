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
  /** Optional explicit requests badge summary for pure rendering and unit tests. */
  requestsBadge?: RequestsBadgeSummary;
}

/**
 * Shared sub-navigation across the Agents family: Your agents, Pair an agent,
 * Starter templates, Agent requests inbox, and Ready-made agents.
 */
export function AgentsSubnav({ active, vault, requestsBadge }: AgentsSubnavProps) {
  const { summary: liveSummary } = usePendingRequests();
  const badge = requestsBadge ?? liveSummary;

  const items: ReadonlyArray<{
    id: AgentsSectionId;
    label: string;
    href: string;
    icon: string;
  }> = [
    { id: "hub", label: "Your agents", href: vaultHref("/agents", vault), icon: "farmer" },
    { id: "pair", label: "Pair an agent", href: vaultHref("/agents/pair", vault), icon: "permit" },
    { id: "templates", label: "Templates", href: vaultHref("/agents/templates", vault), icon: "book" },
    { id: "inbox", label: "Agent requests", href: vaultHref("/inbox", vault), icon: "journal" },
    { id: "ready-made", label: "Ready-made agents", href: vaultHref("/farmhands", vault), icon: "sprout" },
  ];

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
