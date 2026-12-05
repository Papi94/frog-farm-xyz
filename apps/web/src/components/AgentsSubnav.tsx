"use client";

import Link from "next/link";
import type { Address } from "viem";
import { vaultHref } from "@/components/FarmContext";
import { Icon } from "@/components/icons";
import { byoChainAvailability } from "@/lib/farmhandRoster";

export type AgentsSectionId = "hub" | "pair" | "templates" | "inbox" | "ready-made";

export interface AgentsSubnavProps {
  active: AgentsSectionId;
  vault?: Address;
  chainId?: number;
  chainName?: string;
}

/**
 * Shared sub-navigation across the Agents family: Your agents, Pair an agent,
 * Starter templates, Agent requests inbox, and Ready-made agents.
 * Gates the Pair link when BYO pairing is not deployed on the selected network.
 */
export function AgentsSubnav({ active, vault, chainId, chainName }: AgentsSubnavProps) {
  const byo = chainId !== undefined ? byoChainAvailability(chainId, chainName) : undefined;
  const canPair = byo ? byo.canPair : true;

  const items: ReadonlyArray<{
    id: AgentsSectionId;
    label: string;
    href: string;
    icon: string;
    disabled?: boolean;
    disabledTitle?: string;
  }> = [
    { id: "hub", label: "Your agents", href: vaultHref("/agents", vault), icon: "farmer" },
    {
      id: "pair",
      label: "Pair an agent",
      href: vaultHref("/agents/pair", vault),
      icon: "permit",
      disabled: !canPair,
      disabledTitle: byo?.detail,
    },
    { id: "templates", label: "Templates", href: vaultHref("/agents/templates", vault), icon: "book" },
    { id: "inbox", label: "Agent requests", href: vaultHref("/inbox", vault), icon: "journal" },
    { id: "ready-made", label: "Ready-made agents", href: vaultHref("/farmhands", vault), icon: "sprout" },
  ];

  return (
    <nav className="ff-agents-subnav" aria-label="Agent sections">
      {items.map((item) => {
        const isCurrent = item.id === active;
        if (item.disabled) {
          return (
            <button
              key={item.id}
              type="button"
              disabled
              className={`ff-agents-subnav-link is-disabled${isCurrent ? " is-active" : ""}`}
              title={item.disabledTitle}
            >
              <Icon name={item.icon} />
              <span>{item.label}</span>
              <span className="ff-subnav-unavailable-note">Not deployed</span>
            </button>
          );
        }
        return (
          <Link
            key={item.id}
            href={item.href}
            className={`ff-agents-subnav-link${isCurrent ? " is-active" : ""}`}
            aria-current={isCurrent ? "page" : undefined}
          >
            <Icon name={item.icon} />
            <span>{item.label}</span>
          </Link>
        );
      })}
    </nav>
  );
}
