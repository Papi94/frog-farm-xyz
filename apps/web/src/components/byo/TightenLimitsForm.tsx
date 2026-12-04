"use client";

import { useState } from "react";
import { formatUnits } from "viem";
import { Icon } from "@/components/icons";
import { durationLabel, FieldError, fieldErrorProps } from "@/components/ui";
import type { GrantFields } from "@/lib/byo/bundle";
import type { GrantTightening } from "@/lib/byo/proposal";
import {
  draftFromGrant,
  formatGrantEndDate,
  validateTightenDraft,
  type TightenDraft,
} from "./byoView";

export interface TightenLimitsFormProps {
  /** Agent-proposed grant limits that act as hard upper ceilings. */
  proposed: GrantFields;
  inputSymbol: string;
  inputDecimals: number;
  nowSeconds: bigint;
  /** Applied tightening currently active on the review, if any. */
  applied?: GrantTightening;
  disabled?: boolean;
  onApply: (limits: GrantTightening | undefined) => void;
}

const EXPIRY_PRESETS = [
  { label: "1 day", seconds: 86_400n },
  { label: "3 days", seconds: 3n * 86_400n },
  { label: "7 days", seconds: 7n * 86_400n },
] as const;

/**
 * Downward-only owner limit editor shared by PairAgentScreen and InboxScreen.
 * Owners can only lower caps, budget, trades per window, or end date, or lengthen the rate window.
 */
export function TightenLimitsForm({
  proposed,
  inputSymbol,
  inputDecimals,
  nowSeconds,
  applied,
  disabled = false,
  onApply,
}: TightenLimitsFormProps) {
  const initialGrant: GrantFields = applied
    ? {
        ...proposed,
        maxAmountPerTrade: applied.maxAmountPerTrade ?? proposed.maxAmountPerTrade,
        totalBudget: applied.totalBudget ?? proposed.totalBudget,
        maxExecutionsPerWindow: applied.maxExecutionsPerWindow ?? proposed.maxExecutionsPerWindow,
        windowSeconds: applied.windowSeconds ?? proposed.windowSeconds,
        expiry: applied.expiry ?? proposed.expiry,
      }
    : proposed;

  const [draft, setDraft] = useState<TightenDraft>(() =>
    draftFromGrant(initialGrant, inputDecimals, nowSeconds),
  );
  const [submitted, setSubmitted] = useState(false);

  const validation = validateTightenDraft(proposed, draft, inputDecimals, nowSeconds);
  const maxCapText = formatUnits(proposed.maxAmountPerTrade, inputDecimals).replace(/(\.\d*?[1-9])0+$|\.0+$/, "$1");
  const maxBudgetText = formatUnits(proposed.totalBudget, inputDecimals).replace(/(\.\d*?[1-9])0+$|\.0+$/, "$1");
  const minWindowHours = Math.max(1, Math.ceil(proposed.windowSeconds / 3_600));

  const update = <K extends keyof TightenDraft>(key: K, value: TightenDraft[K]) => {
    setDraft((prev) => ({ ...prev, [key]: value }));
  };

  const applyPresetExpiry = (seconds: bigint) => {
    const candidate = nowSeconds + seconds;
    const clamped = candidate > proposed.expiry ? proposed.expiry : candidate;
    update("expiryUnix", clamped.toString());
  };

  const handleApply = () => {
    setSubmitted(true);
    if (!validation.ok) return;
    onApply(validation.limits);
  };

  const handleReset = () => {
    setDraft(draftFromGrant(proposed, inputDecimals, nowSeconds));
    setSubmitted(false);
    onApply(undefined);
  };

  const showErrors = submitted || !validation.ok;
  const activeExpiry = /^\d+$/.test(draft.expiryUnix) ? BigInt(draft.expiryUnix) : proposed.expiry;

  return (
    <div className="barn-stock-preview byo-tighten-box" role="group" aria-label="Tighten limits downward">
      <div className="money-tile-head">
        <div>
          <span className="fh-qa-kicker">TIGHTEN LIMITS BEFORE SIGNING</span>
          <p className="small muted">
            Numbers can only move stricter than what your agent asked for. Frog Farm rebuilds the exact on-chain call.
          </p>
        </div>
        {applied && <span className="badge badge-info">Tightened by you</span>}
      </div>

      <div className="byo-tighten-grid">
        <label className="field">
          <span>Max per trade · {inputSymbol}</span>
          <input
            type="text"
            inputMode="decimal"
            className="input mono"
            value={draft.maxAmountPerTrade}
            disabled={disabled}
            onChange={(e) => update("maxAmountPerTrade", e.target.value)}
            {...fieldErrorProps("byo-err-cap", showErrors ? validation.errors.maxAmountPerTrade : undefined)}
          />
          <small className="muted">At most {maxCapText} {inputSymbol}</small>
          <FieldError id="byo-err-cap" message={showErrors ? validation.errors.maxAmountPerTrade : undefined} />
        </label>

        <label className="field">
          <span>Total budget · {inputSymbol}</span>
          <input
            type="text"
            inputMode="decimal"
            className="input mono"
            value={draft.totalBudget}
            disabled={disabled}
            onChange={(e) => update("totalBudget", e.target.value)}
            {...fieldErrorProps("byo-err-budget", showErrors ? validation.errors.totalBudget : undefined)}
          />
          <small className="muted">At most {maxBudgetText} {inputSymbol}</small>
          <FieldError id="byo-err-budget" message={showErrors ? validation.errors.totalBudget : undefined} />
        </label>

        <label className="field">
          <span>Max trades per window</span>
          <input
            type="number"
            min={1}
            max={proposed.maxExecutionsPerWindow}
            step={1}
            className="input mono"
            value={draft.maxExecutionsPerWindow}
            disabled={disabled}
            onChange={(e) => update("maxExecutionsPerWindow", e.target.value)}
            {...fieldErrorProps("byo-err-execs", showErrors ? validation.errors.maxExecutionsPerWindow : undefined)}
          />
          <small className="muted">At most {proposed.maxExecutionsPerWindow} trades</small>
          <FieldError id="byo-err-execs" message={showErrors ? validation.errors.maxExecutionsPerWindow : undefined} />
        </label>

        <label className="field">
          <span>Rate window length · hours</span>
          <input
            type="number"
            min={minWindowHours}
            step={1}
            className="input mono"
            value={draft.windowHours}
            disabled={disabled}
            onChange={(e) => update("windowHours", e.target.value)}
            {...fieldErrorProps("byo-err-window", showErrors ? validation.errors.windowHours : undefined)}
          />
          <small className="muted">At least {durationLabel(proposed.windowSeconds)}</small>
          <FieldError id="byo-err-window" message={showErrors ? validation.errors.windowHours : undefined} />
        </label>
      </div>

      <div className="byo-expiry-picker">
        <span className="fh-qa-kicker">END DATE · EARLIER OR PROPOSED</span>
        <div className="actions">
          {EXPIRY_PRESETS.filter((preset) => nowSeconds + preset.seconds < proposed.expiry).map((preset) => {
            const target = nowSeconds + preset.seconds;
            const selected = activeExpiry === target;
            return (
              <button
                key={preset.label}
                type="button"
                className={`game-btn game-btn-sm ${selected ? "game-btn-gold" : "game-btn-parchment"}`}
                disabled={disabled}
                onClick={() => applyPresetExpiry(preset.seconds)}
              >
                {preset.label}
              </button>
            );
          })}
          <button
            type="button"
            className={`game-btn game-btn-sm ${activeExpiry === proposed.expiry ? "game-btn-gold" : "game-btn-parchment"}`}
            disabled={disabled}
            onClick={() => update("expiryUnix", proposed.expiry.toString())}
          >
            Proposed end date
          </button>
        </div>
        <p className="small muted">
          Selected end: <strong>{formatGrantEndDate(activeExpiry)}</strong> · Proposed ceiling:{" "}
          {formatGrantEndDate(proposed.expiry)}
        </p>
        <FieldError id="byo-err-expiry" message={showErrors ? validation.errors.expiryUnix : undefined} />
      </div>

      <div className="actions">
        <button
          type="button"
          className="game-btn game-btn-wood game-btn-sm"
          disabled={disabled || !validation.ok}
          onClick={handleApply}
        >
          <Icon name="check" /> Apply tightened limits
        </button>
        {(applied || validation.changed) && (
          <button
            type="button"
            className="text-link small"
            disabled={disabled}
            onClick={handleReset}
          >
            Reset to proposed limits
          </button>
        )}
      </div>
    </div>
  );
}
