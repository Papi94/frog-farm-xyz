"use client";

import { useId } from "react";
import { PERMIT_PRESETS } from "@/lib/permit";
import { parseAmount } from "@/lib/format";
import { parseRateLimit, WINDOW_PRESETS, windowSecondsOf, type WizardSide } from "@/lib/wizard";
import { durationLabel, FieldError, fieldErrorProps } from "./ui";

export function PermitSideEditor({
  sideKey, from, side, onChange, allowDisable = true, validate = false, decimals,
}: {
  sideKey: "buy" | "sell";
  from: string;
  side: WizardSide;
  onChange: (patch: (s: WizardSide) => void) => void;
  allowDisable?: boolean;
  validate?: boolean;
  decimals?: number;
}) {
  const windowId = useId();
  const seconds = windowSecondsOf(side);
  const perTrade = validate && decimals !== undefined ? parseAmount(side.perTrade, decimals) : undefined;
  const budget = validate && decimals !== undefined ? parseAmount(side.budget, decimals) : undefined;
  const capError = validate ? (!perTrade ? "Enter a valid positive per-trade cap."
    : budget !== undefined && perTrade > budget ? "The per-trade cap cannot exceed the total budget." : undefined) : undefined;
  const budgetError = validate && !budget ? "Enter a valid positive total budget." : undefined;
  const rateErrors = validate ? parseRateLimit(side).errors : [];
  const executionsError = rateErrors.find((error) => error.startsWith("max executions"));
  const windowError = rateErrors.find((error) => !error.startsWith("max executions"));
  const standard = PERMIT_PRESETS.Standard[sideKey];
  return (
    <fieldset className="permit-side">
      <legend>{allowDisable ? sideKey === "buy" ? "Buy limits" : "Sell limits" : "New limits"}</legend>
      {allowDisable && (
        <label className="flow-check">
          <input type="checkbox" checked={side.enabled} onChange={(e) => onChange((s) => void (s.enabled = e.target.checked))} />
          <span>Allow {sideKey === "buy" ? "buys" : "sells"}</span>
        </label>
      )}
      {side.enabled && (
        <>
          <div className="form-grid">
            <label className="field">
              <span>Per-trade cap</span>
              <div className="flow-input-unit">
                <input {...fieldErrorProps(`${windowId}-cap`, capError)} inputMode="decimal" value={side.perTrade} onChange={(e) => onChange((s) => void (s.perTrade = e.target.value))} />
                <span>{from}</span>
              </div>
              <FieldError id={`${windowId}-cap`} message={capError} />
              <small>{allowDisable ? `Standard: ${standard[0]} ${from} per trade.` : "Maximum input per trade."}</small>
            </label>
            <label className="field">
              <span>Total budget</span>
              <div className="flow-input-unit">
                <input {...fieldErrorProps(`${windowId}-budget`, budgetError)} inputMode="decimal" value={side.budget} onChange={(e) => onChange((s) => void (s.budget = e.target.value))} />
                <span>{from}</span>
              </div>
              <FieldError id={`${windowId}-budget`} message={budgetError} />
              <small>{allowDisable ? `Total the operator can spend. Standard: ${standard[1]} ${from}.` : "Maximum input across the new grant."}</small>
            </label>
          </div>
          <fieldset className="ff-rate">
            <legend>Rate limit</legend>
            <div className="form-grid">
              <label className="field">
                <span>Max executions</span>
                <div className="flow-input-unit">
                  <input {...fieldErrorProps(`${windowId}-executions`, executionsError)} inputMode="numeric" value={side.maxExecutions} onChange={(e) => onChange((s) => void (s.maxExecutions = e.target.value))} />
                  <span>per window</span>
                </div>
                <FieldError id={`${windowId}-executions`} message={executionsError} />
              </label>
              <div className="field">
                <span id={windowId}>Window</span>
                <div className="ws-segment ff-window" role="radiogroup" aria-labelledby={windowId}>
                  {[...WINDOW_PRESETS.map((w) => ({ id: w.id, label: w.id })), { id: "custom" as const, label: "Custom" }].map((w) => (
                    <label key={w.id} className={`ws-segment-btn ${side.window === w.id ? "is-active" : ""}`}>
                      <input className="sr-only" type="radio" name={windowId} checked={side.window === w.id}
                        onChange={() => onChange((s) => void (s.window = w.id))} />
                      {w.label}
                    </label>
                  ))}
                </div>
              </div>
            </div>
            {side.window === "custom" && (
              <label className="field">
                <span>Custom window</span>
                <div className="flow-input-unit">
                  <input {...fieldErrorProps(`${windowId}-window-error`, windowError)} inputMode="decimal" value={side.customWindowHours} onChange={(e) => onChange((s) => void (s.customWindowHours = e.target.value))} />
                  <span>hours</span>
                </div>
              </label>
            )}
            <p className="small muted">
              {seconds
                ? `At most ${side.maxExecutions || "?"} successful executions per ${durationLabel(seconds)}. A window opens at the first execution after the last one ends; reverted executions do not count. Recommended: 4 per 6 hours.`
                : "Enter a valid window."}
            </p>
          </fieldset>
        </>
      )}
    </fieldset>
  );
}
