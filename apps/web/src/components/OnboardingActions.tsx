"use client";

import Link from "next/link";
import { Icon } from "@/components/icons";
import type { OnboardingAction, OnboardingStep } from "@/lib/onboarding";

const ICONS: Record<string, "wallet" | "plus" | "sprout" | "farmer" | "permit" | "barn"> = {
  connect: "wallet",
  create: "plus",
  deposit: "sprout",
  hire: "farmer",
  farmhands: "farmer",
  pair: "permit",
  view: "barn",
};

/** Renders one onboarding step: the gold primary button, then plain secondary buttons. */
export function OnboardingActions({
  step,
  onConnect,
  onCreate,
  hero = false,
  className = "meadow-primary-actions",
}: {
  step: OnboardingStep;
  onConnect?: () => void;
  onCreate?: () => void;
  hero?: boolean;
  className?: string;
}) {
  const button = (action: OnboardingAction, primary: boolean) => {
    const cls = primary ? `game-btn game-btn-gold${hero ? " game-btn-hero" : ""}` : "game-btn game-btn-wood";
    const content = (
      <>
        <Icon name={ICONS[action.id] ?? "arrow"} /> {action.label}
      </>
    );
    if (action.kind === "href") {
      return (
        <Link key={action.id} href={action.href} className={cls} data-onboarding-action={action.id}>
          {content}
        </Link>
      );
    }
    return (
      <button
        key={action.id}
        type="button"
        className={cls}
        data-onboarding-action={action.id}
        onClick={action.kind === "connect" ? onConnect : onCreate}
      >
        {content}
      </button>
    );
  };
  return (
    <div className={className}>
      {button(step.primary, true)}
      {step.secondary.map((action) => button(action, false))}
    </div>
  );
}
