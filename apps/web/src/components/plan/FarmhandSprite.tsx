"use client";

import "@/styles/plan.css";
import { art, type ArtAsset } from "@/art/manifest";
import { SpotArt } from "../SpotArt";
import type { LivenessStatus, PlanActivity, PlanState, SpriteMotionState } from "./types";

export interface FarmhandSpriteProps {
  /** Strategy or Farmhand slug, e.g. "weathervane", "trench-digger", or null for BYO. */
  farmhand?: string | null;
  kind?: "hosted" | "byo";
  /** Three motion states: checking, waiting, acting. */
  state: SpriteMotionState;
  /** Uses resting art when the plan is parked or finished and not acting. */
  resting?: boolean;
  /** Optional plain label overriding the default state pill text. */
  statusLabel?: string;
  /** Optional quiet caption shown below the state pill. */
  caption?: string;
  size?: "md" | "sm";
  className?: string;
}

/** Maps plan state, activity, liveness, and report state to the three sprite motion states. */
export function deriveSpriteState(input: {
  planState?: PlanState;
  activity?: PlanActivity;
  liveness?: LivenessStatus;
  reportState?: string;
}): SpriteMotionState {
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
  return "waiting";
}

function resolveFarmhandArt(
  farmhand: string | null | undefined,
  kind: "hosted" | "byo" | undefined,
  state: SpriteMotionState,
  resting: boolean,
): ArtAsset {
  if (farmhand === "weathervane") {
    return resting && state === "waiting" ? art.weathervaneResting : art.weathervane;
  }
  if (farmhand === "trench-digger") {
    return art.trenchDigger;
  }
  if (farmhand === "blue-chip") {
    return art.blueChipPepe;
  }
  if (kind === "byo") {
    return art.customAgentFarmhand;
  }
  return art.restingFarmhand;
}

function defaultStatusLabel(state: SpriteMotionState, resting: boolean): string {
  switch (state) {
    case "checking":
      return "Checking now";
    case "acting":
      return "Acting now";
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
