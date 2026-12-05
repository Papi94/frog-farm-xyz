"use client";

import "@/styles/plan.css";
import { art, type ArtAsset } from "@/art/manifest";
import { SpotArt } from "../SpotArt";
import { isRoutinePauseReasonCode } from "./catalogAdapter";
import type {
  LivenessStatus,
  PlanActivity,
  PlanEndReason,
  PlanState,
  SpriteMotionState,
} from "./types";

export interface FarmhandSpriteProps {
  /** Strategy or Farmhand slug, e.g. "weathervane", "trench-digger", or null for BYO. */
  farmhand?: string | null;
  kind?: "hosted" | "byo";
  /** Sprite motion state mapped from real plan state, activity, end reason, and liveness. */
  state: SpriteMotionState;
  /** Uses resting art when the plan is paused, parked, or finished and not acting. */
  resting?: boolean;
  /** Optional plain label overriding the default state pill text. */
  statusLabel?: string;
  /** Optional quiet caption shown below the state pill. */
  caption?: string;
  size?: "md" | "sm";
  className?: string;
}

/**
 * Maps real plan state, activity, end reason, liveness, and verified report state to the Farmhand sprite state.
 * Never invents states beyond the indexer summary and v2 report schemas.
 */
export function deriveSpriteState(input: {
  planState?: PlanState;
  activity?: PlanActivity;
  endReason?: PlanEndReason;
  liveness?: LivenessStatus;
  reportState?: string;
  reasonCode?: string | null;
  unverifiedHosted?: boolean;
}): SpriteMotionState {
  if (input.unverifiedHosted) {
    return "idle";
  }
  const routinePaused =
    input.planState !== "parked" &&
    input.reportState !== "parked" &&
    (input.activity === "paused" || input.reportState === "paused") &&
    isRoutinePauseReasonCode(input.reasonCode);
  if (
    input.planState === "parked" ||
    input.reportState === "parked" ||
    (!routinePaused && (input.activity === "paused" || input.reportState === "paused"))
  ) {
    return "parked";
  }
  if (input.endReason === "took-profit") {
    return "celebrating";
  }
  if (
    input.planState === "finished" ||
    input.reportState === "finished" ||
    input.activity === "no-cash" ||
    input.liveness === "quiet"
  ) {
    return "idle";
  }
  if (
    input.reportState === "buying" ||
    input.reportState === "selling" ||
    input.activity === "buying" ||
    input.activity === "selling"
  ) {
    return "acting";
  }
  if (
    input.planState === "starting" ||
    input.reportState === "starting" ||
    input.liveness === "first-check-pending"
  ) {
    return "checking";
  }
  if (
    input.activity === "holding" ||
    input.activity === "sell-only" ||
    input.reportState === "holding"
  ) {
    return "working";
  }
  return "waiting";
}

/** Selects Farmhand artwork strictly from the checked-in art manifest for the sprite's current state. */
export function resolveFarmhandArt(
  farmhand: string | null | undefined,
  kind: "hosted" | "byo" | undefined,
  state: SpriteMotionState,
  resting: boolean,
): ArtAsset {
  const calm = state === "parked" || state === "idle" || (resting && state === "waiting");
  if (farmhand === "weathervane") {
    return calm ? art.weathervaneResting : art.weathervane;
  }
  if (farmhand === "trench-digger") {
    return calm ? art.restingFarmhand : art.trenchDigger;
  }
  if (farmhand === "blue-chip") {
    if (calm) return art.restingFarmhand;
    return state === "working" || state === "acting" ? art.blueChipAtWork : art.blueChipPepe;
  }
  if (kind === "byo") {
    return art.customAgentFarmhand;
  }
  if (state === "celebrating") {
    return art.farmerWelcome;
  }
  if (state === "working" || state === "acting") {
    return art.hashAtWork;
  }
  return art.restingFarmhand;
}

function defaultStatusLabel(state: SpriteMotionState, resting: boolean): string {
  switch (state) {
    case "checking":
      return "Checking now";
    case "acting":
      return "Acting now";
    case "working":
      return "Working";
    case "celebrating":
      return "Target reached";
    case "parked":
      return "Parked";
    case "idle":
      return "Idle";
    case "waiting":
      return resting ? "Resting" : "Watching";
  }
}

/** Animated storybook Farmhand portrait with three motion states and full reduced-motion support. */
export function FarmhandSprite({
  farmhand,
  kind = "hosted",
  state,
  resting = false,
  statusLabel,
  caption,
  size = "md",
  className = "",
}: FarmhandSpriteProps) {
  const asset = resolveFarmhandArt(farmhand, kind, state, resting);
  const pillText = statusLabel ?? defaultStatusLabel(state, resting);
  const slug = farmhand ?? (kind === "byo" ? "byo" : "hosted");

  return (
    <div
      className={`plan-sprite${size === "sm" ? " plan-sprite--sm" : ""}${className ? ` ${className}` : ""}`}
      data-sprite-state={state}
      data-farmhand={slug}
    >
      <div className="plan-sprite-frame">
        <span className="plan-sprite-halo" aria-hidden="true" />
        <SpotArt asset={asset} className="plan-sprite-art" />
      </div>
      <span className="plan-sprite-pill">
        <span className="plan-sprite-dot" aria-hidden="true" />
        {pillText}
      </span>
      {caption && <p className="plan-sprite-caption">{caption}</p>}
    </div>
  );
}
