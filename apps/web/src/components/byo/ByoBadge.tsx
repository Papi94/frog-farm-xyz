"use client";

import { art } from "@/art/manifest";
import { Icon } from "@/components/icons";
import { SpotArt } from "@/components/SpotArt";

export interface ByoBadgeProps {
  /** Renders the Mechanic portrait thumbnail beside the badge label. */
  showArt?: boolean;
  /** Compact inline pill without extra framing. */
  compact?: boolean;
  className?: string;
}

/**
 * Canonical identity badge for user-supplied external agents.
 * Uses the Mechanic art from src/art/manifest.ts and always distinguishes BYO from hosted Farmhands.
 */
export function ByoBadge({ showArt = false, compact = false, className = "" }: ByoBadgeProps) {
  if (!showArt) {
    return (
      <span className={`badge byo-badge${compact ? " byo-badge--compact" : ""}${className ? ` ${className}` : ""}`}>
        <Icon name="tools" /> Your own agent · Not run by Frog Farm
      </span>
    );
  }

  return (
    <div className={`byo-badge-stage${compact ? " byo-badge-stage--compact" : ""}${className ? ` ${className}` : ""}`}>
      <span className="byo-badge-thumb">
        <SpotArt asset={art.customAgentFarmhand} className="byo-badge-art" priority />
      </span>
      <span className="badge byo-badge">
        <Icon name="tools" /> Your own agent · Not run by Frog Farm
      </span>
    </div>
  );
}
