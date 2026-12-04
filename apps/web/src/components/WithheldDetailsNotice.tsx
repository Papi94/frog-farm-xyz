"use client";

import type { DetailsAccess } from "@/lib/auth/gated";
import { Icon } from "./icons";

export interface WithheldDetailsNoticeProps {
  /** Result of detailsAccess(withheld, session) from lib/auth/gated. */
  access: DetailsAccess;
  /** Opens the Wallet Sign-In prompt when access is "sign-in" or "switch-account". */
  onSignIn?: () => void;
  /** Compact layout for inline activity rows and report cards. */
  compact?: boolean;
  className?: string;
}

function copyForAccess(access: Exclude<DetailsAccess, "visible">): {
  title: string;
  body: string;
  canSignIn: boolean;
} {
  switch (access) {
    case "sign-in":
      return {
        title: "Sign in to see details",
        body: "This check is signed and recorded. Sign in with the vault owner wallet to view private agent details.",
        canSignIn: true,
      };
    case "switch-account":
      return {
        title: "Sign in to see details",
        body: "You are signed in as a different wallet. Sign in with the connected vault owner wallet to unlock these details.",
        canSignIn: true,
      };
    case "owner-only":
      return {
        title: "Private to the vault owner",
        body: "This check is signed and recorded, and its private details are visible only to the owner of this vault.",
        canSignIn: false,
      };
    case "unavailable-here":
      return {
        title: "Private details hidden on this preview",
        body: "This check is signed and recorded. Open frogfarm.xyz and sign in with your owner wallet to see private agent details.",
        canSignIn: false,
      };
    case "checking":
      return {
        title: "Checking sign-in session…",
        body: "Checking whether this browser is signed in for private agent details.",
        canSignIn: false,
      };
  }
}

/**
 * Calm, honest placeholder shown wherever an indexer report payload is withheld for the vault owner.
 * Driven strictly by detailsAccess(withheld, session).
 */
export function WithheldDetailsNotice({
  access,
  onSignIn,
  compact = false,
  className = "",
}: WithheldDetailsNoticeProps) {
  if (access === "visible") return null;
  const copy = copyForAccess(access);

  return (
    <div
      className={`ff-withheld-box${compact ? " ff-withheld-box--compact" : ""}${className ? ` ${className}` : ""}`}
      role="status"
      data-withheld-access={access}
    >
      <span className="ff-withheld-icon" aria-hidden="true">
        <Icon name={copy.canSignIn ? "lock" : "shield"} />
      </span>
      <div className="ff-withheld-copy">
        <strong>{copy.title}</strong>
        <p>{copy.body}</p>
      </div>
      {copy.canSignIn && onSignIn && (
        <button
          type="button"
          className="game-btn game-btn-gold game-btn-sm ff-withheld-action"
          onClick={onSignIn}
        >
          <Icon name="lock" />
          <span>Sign in to see details</span>
        </button>
      )}
    </div>
  );
}
