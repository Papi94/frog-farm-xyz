"use client";

import Link from "next/link";
import { useState } from "react";
import { Icon } from "@/components/icons";
import { Modal } from "@/components/ui";
import type { OnboardingAction, OnboardingStep } from "@/lib/onboarding";

const ICONS: Record<string, "wallet" | "plus" | "sprout" | "farmer" | "permit" | "barn"> = {
  connect: "wallet",
  create: "plus",
  deposit: "sprout",
  hire: "farmer",
  farmhands: "farmer",
  pair: "permit",
  own: "permit",
  "add-agent": "farmer",
  view: "barn",
};

/** The small "Add an agent" dialog: two ways forward, each a plain link with one line of detail. */
export function OnboardingChoiceDialog({
  action,
  onClose,
}: {
  action: Extract<OnboardingAction, { kind: "choose" }>;
  onClose: () => void;
}) {
  return (
    <Modal title={action.title} onClose={onClose} dialogKind="onboarding-choice">
      <div className="stack" data-onboarding-choice={action.id}>
        <p className="muted">{action.body}</p>
        {action.choices.map((choice) => (
          <Link key={choice.id} href={choice.href} className="ff-choice-tile" data-onboarding-choice-option={choice.id}>
            <span className="ff-choice-icon" aria-hidden="true">
              <Icon name={ICONS[choice.id] ?? "arrow"} />
            </span>
            <span className="ff-choice-copy">
              <strong>{choice.label}</strong>
              <span className="small muted">{choice.detail}</span>
            </span>
            <Icon name="arrow" />
          </Link>
        ))}
      </div>
    </Modal>
  );
}

/** Renders one onboarding step: the gold primary button, then plain secondary buttons. */
export function OnboardingActions({
  step,
  onConnect,
  onCreate,
  hero = false,
  className = "meadow-primary-actions",
  initialChoiceOpen = false,
}: {
  step: OnboardingStep;
  onConnect?: () => void;
  onCreate?: () => void;
  hero?: boolean;
  className?: string;
  /** Opens the choice dialog on first render; used by the screenshot fixture and tests. */
  initialChoiceOpen?: boolean;
}) {
  const [choosing, setChoosing] = useState<Extract<OnboardingAction, { kind: "choose" }> | undefined>(
    initialChoiceOpen && step.primary.kind === "choose" ? step.primary : undefined,
  );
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
        aria-haspopup={action.kind === "choose" ? "dialog" : undefined}
        onClick={
          action.kind === "choose" ? () => setChoosing(action) : action.kind === "connect" ? onConnect : onCreate
        }
      >
        {content}
      </button>
    );
  };
  return (
    <>
      {hero && step.secondary.length > 0 ? (
        // Hero: the one gold action on its own row, the two other ways paired below it, so nothing wraps alone.
        <>
          <div className={className}>{button(step.primary, true)}</div>
          <div className={className} data-onboarding-secondary>
            {step.secondary.map((action) => button(action, false))}
          </div>
        </>
      ) : (
        <div className={className}>
          {button(step.primary, true)}
          {step.secondary.map((action) => button(action, false))}
        </div>
      )}
      {choosing && <OnboardingChoiceDialog action={choosing} onClose={() => setChoosing(undefined)} />}
    </>
  );
}
