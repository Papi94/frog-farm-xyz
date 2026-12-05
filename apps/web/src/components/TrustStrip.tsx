"use client";

import Link from "next/link";
import type { Address } from "viem";
import { Icon } from "@/components/icons";
import { BYO_TRUST_PILLARS, protectionsHref } from "@/lib/byoTemplates";

export interface TrustStripProps {
  /** Active vault so every trust item links straight to that vault's Protections tab. */
  vault?: Address;
  /** Compact inline strip for the Home signpost, plain chips plus one link. Full card strip elsewhere. */
  compact?: boolean;
  className?: string;
}

/**
 * Four-pillar on-chain guarantee strip linking directly to Vault Protections.
 * Items: Your keys, your vault · Limits enforced on-chain · Every action signed · Revoke anytime.
 */
export function TrustStrip({ vault, compact = false, className = "" }: TrustStripProps) {
  const href = protectionsHref(vault);

  if (compact) {
    return (
      <div className={`ff-trust-strip ff-trust-strip--compact${className ? ` ${className}` : ""}`} role="region" aria-label="Vault protections">
        <ul className="ff-trust-list">
          {BYO_TRUST_PILLARS.map((item) => (
            <li key={item.id}>
              <span className="ff-trust-pill" title={item.detail}>
                <Icon name={item.icon} />
                <span>{item.label}</span>
              </span>
            </li>
          ))}
        </ul>
        <Link href={href} className="ff-trust-protections-link">
          How your vault protects you <Icon name="arrow" />
        </Link>
      </div>
    );
  }

  return (
    <section className={`ff-trust-strip ff-trust-strip--card${className ? ` ${className}` : ""}`} aria-label="Vault protections">
      <div className="ff-trust-head">
        <div>
          <span className="barn-kicker">
            <Icon name="shield" /> ON-CHAIN PROTECTIONS
          </span>
          <h2>Every agent trades inside limits you control</h2>
        </div>
        <Link href={href} className="game-btn game-btn-parchment game-btn-sm">
          <Icon name="shield" /> Open Protections
        </Link>
      </div>

      <ul className="ff-trust-grid">
        {BYO_TRUST_PILLARS.map((item) => (
          <li key={item.id}>
            <Link href={href} className="ff-trust-tile">
              <span className="ff-trust-icon" aria-hidden="true">
                <Icon name={item.icon} />
              </span>
              <span className="ff-trust-copy">
                <strong>{item.label}</strong>
                <small>{item.detail}</small>
              </span>
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}
