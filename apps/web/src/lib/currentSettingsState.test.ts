import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { Hex } from "viem";
import { CurrentSettingsNotice } from "@/components/CurrentSettingsNotice";
import { SettingsOwnerCheckRetryError, type CurrentFarmhandSettings } from "@/farmhands/settings/current";
import type { FarmhandSettings } from "@/farmhands/settings/validation";
import { describeCurrentSettingsState } from "./currentSettingsState";

const HASH = "0x1111111111111111111111111111111111111111111111111111111111111111" as Hex;
const TX_HASH = "0x2222222222222222222222222222222222222222222222222222222222222222" as Hex;

const VERIFIED_WEATHERVANE: CurrentFarmhandSettings<FarmhandSettings> = {
  settings: {
    schemaVersion: "2",
    farmhand: "weathervane",
    rulebook: "regime-switch-2.0.0",
    chainId: 296,
    stable: "0x600d1f5c7116e9b9001fd8d633446f902c8be5fb",
    asset: "0x9a65dcb03d3e1fbf2d4608f35fb126d8d98171e1",
    maDays: 50,
    hysteresisPct: 3,
    riskOnSharePct: 60,
    rebalanceBandPct: 10,
    lossParkPct: 15,
    onPark: "hold",
    resumeNonce: 0,
    decisionModel: "off",
    newsGate: "on",
  },
  settingsHash: HASH,
  transactionHash: TX_HASH,
  blockNumber: 123n,
  transactionIndex: 0,
  source: "chain",
};

describe("currentSettingsState and retry rendering", () => {
  it("maps SettingsOwnerCheckRetryError on Hedera to an honest retry state without exposing stale settings", () => {
    for (const id of [295, 296]) {
      const state = describeCurrentSettingsState(
        { id },
        {
          data: VERIFIED_WEATHERVANE,
          error: new SettingsOwnerCheckRetryError(),
        },
      );
      expect(state).toEqual({
        kind: "retry",
        message: "Couldn't confirm who sent these settings. Hedera's mirror node didn't answer.",
        actionLabel: "Try again",
      });
      expect("settings" in state).toBe(false);

      const html = renderToStaticMarkup(
        createElement(CurrentSettingsNotice, {
          state,
          onRetry: () => undefined,
          context: "fine-print",
        }),
      );
      expect(html).toContain("Hedera&#x27;s mirror node didn&#x27;t answer.");
      expect(html).toContain("Try again");
      expect(html.toLowerCase()).not.toContain("invalid");
      expect(html).not.toContain("regime-switch-2.0.0");
      expect(html).not.toContain("Weathervane");
    }
  });

  it("maps SettingsOwnerCheckRetryError on non-Hedera chains to a neutral sender-check retry state", () => {
    const state = describeCurrentSettingsState(
      { id: 84532 },
      { error: new SettingsOwnerCheckRetryError() },
    );
    expect(state.kind).toBe("retry");
    if (state.kind === "retry") {
      expect(state.message).toContain("Couldn't confirm who sent these settings.");
      expect(state.message).not.toContain("Hedera");
      expect(state.message.toLowerCase()).not.toContain("invalid");
    }
  });

  it("renders verified settings only when confirmation succeeds without retry errors", () => {
    const state = describeCurrentSettingsState({ id: 296 }, { data: VERIFIED_WEATHERVANE });
    expect(state.kind).toBe("verified");
    if (state.kind === "verified") {
      expect(state.farmhandName).toBe("Weathervane");
      expect(state.rulebook).toBe("regime-switch-2.0.0");
    }

    const hireHtml = renderToStaticMarkup(
      createElement(CurrentSettingsNotice, { state, context: "hire" }),
    );
    expect(hireHtml).toContain("Weathervane");
    expect(hireHtml).toContain("regime-switch-2.0.0");

    const finePrintHtml = renderToStaticMarkup(
      createElement(CurrentSettingsNotice, { state, context: "fine-print" }),
    );
    expect(finePrintHtml).toContain("Current verified on-chain settings");
    expect(finePrintHtml).toContain(HASH);
  });

  it("returns none when no settings exist and no error occurred", () => {
    expect(describeCurrentSettingsState({ id: 296 }, { data: null })).toEqual({ kind: "none" });
    expect(describeCurrentSettingsState({ id: 296 }, {})).toEqual({ kind: "none" });
  });
});
