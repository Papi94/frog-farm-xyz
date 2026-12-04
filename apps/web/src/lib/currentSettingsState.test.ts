import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { Address, Hex } from "viem";
import { art } from "@/art/manifest";
import { CurrentSettingsNotice } from "@/components/CurrentSettingsNotice";
import { getChainConfig } from "@/config/chains";
import { SettingsOwnerCheckRetryError, type CurrentFarmhandSettings } from "@/farmhands/settings/current";
import type { FarmhandSettings } from "@/farmhands/settings/validation";
import { describeVaultOperators } from "@/screens/FarmMapScreen";
import type { GrantView } from "./chainReads";
import { deriveVaultHostedFarmhand, describeCurrentSettingsState, resolveHostedFarmhand } from "./currentSettingsState";

const HASH = "0x1111111111111111111111111111111111111111111111111111111111111111" as Hex;
const TX_HASH = "0x2222222222222222222222222222222222222222222222222222222222222222" as Hex;
const hedera = getChainConfig(296)!;
const HOSTED_OP = hedera.farmhandOperator as Address;

const VERIFIED_TRENCH_DIGGER: CurrentFarmhandSettings<FarmhandSettings> = {
  settings: {
    schemaVersion: "1",
    farmhand: "trench-digger",
    rulebook: "trench-digger-1.0.0",
    chainId: 296,
    stable: "0x600d1f5c7116e9b9001fd8d633446f902c8be5fb",
    assets: ["0x9a65dcb03d3e1fbf2d4608f35fb126d8d98171e1"],
    triggers: [{ kind: "drop24hPct", pct: 5 }],
    buySize: "25",
    cooldownHours: 12,
    maxBuysPerDay: 2,
    priceSource: "coinbase",
    maxSourceGapPct: 2,
    newsGate: "on",
  },
  settingsHash: HASH,
  transactionHash: TX_HASH,
  blockNumber: 124n,
  transactionIndex: 0,
  source: "chain",
};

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

  it("resolves hosted Farmhand identity and character art for Weathervane, Trench Digger, no settings, and retry", () => {
    // 1. Verified Weathervane settings
    const wvState = describeCurrentSettingsState(hedera, { data: VERIFIED_WEATHERVANE });
    const wvActive = resolveHostedFarmhand(wvState, "active");
    const wvResting = resolveHostedFarmhand(wvState, "resting");
    expect(wvActive.name).toBe("Weathervane");
    expect(wvActive.art).toBe(art.weathervane);
    expect(wvResting.art).toBe(art.weathervaneResting);
    expect(wvActive.showWeathervaneGuide).toBe(true);
    expect(describeVaultOperators(hedera, [HOSTED_OP], wvState)).toMatchObject({
      label: "Weathervane",
      isHosted: true,
      avatarSrc: art.weathervane.src,
      art: art.weathervaneResting,
    });

    // 2. Verified Trench Digger settings — never mislabelled as Weathervane
    const tdState = describeCurrentSettingsState(hedera, { data: VERIFIED_TRENCH_DIGGER });
    const tdIdentity = resolveHostedFarmhand(tdState, "resting");
    expect(tdIdentity.name).toBe("Trench Digger");
    expect(tdIdentity.art).toBe(art.trenchDigger);
    expect(tdIdentity.avatarSrc).toBe(art.trenchDigger.src);
    expect(tdIdentity.showWeathervaneGuide).toBe(false);
    expect(tdIdentity.howItDecidesTitle).toContain("Trench Digger");
    expect(describeVaultOperators(hedera, [HOSTED_OP], tdState)).toMatchObject({
      label: "Trench Digger",
      isHosted: true,
      avatarSrc: art.trenchDigger.src,
      art: art.trenchDigger,
    });

    // 3. No settings (or still loading) — neutral "Hosted Farmhand"
    const noneState = describeCurrentSettingsState(hedera, { data: null });
    const noneIdentity = resolveHostedFarmhand(noneState, "active");
    expect(noneIdentity.name).toBe("Hosted Farmhand");
    expect(noneIdentity.art).toBe(art.restingFarmhand);
    expect(noneIdentity.showWeathervaneGuide).toBe(false);
    expect(describeVaultOperators(hedera, [HOSTED_OP], noneState)).toMatchObject({
      label: "Hosted Farmhand",
      isHosted: true,
      avatarSrc: art.restingFarmhand.src,
      art: art.restingFarmhand,
    });

    // 4. Retry (and generic error) — neutral "Hosted Farmhand", never exposes stale settings
    const retryState = describeCurrentSettingsState(hedera, {
      data: VERIFIED_TRENCH_DIGGER,
      error: new SettingsOwnerCheckRetryError(),
    });
    const retryIdentity = resolveHostedFarmhand(retryState, "active");
    expect(retryIdentity.name).toBe("Hosted Farmhand");
    expect(retryIdentity.art).toBe(art.restingFarmhand);
    expect(describeVaultOperators(hedera, [HOSTED_OP], retryState)).toMatchObject({
      label: "Hosted Farmhand",
      isHosted: true,
      avatarSrc: art.restingFarmhand.src,
      art: art.restingFarmhand,
    });

    const errState = describeCurrentSettingsState(hedera, { error: new Error("RPC down") });
    expect(resolveHostedFarmhand(errState, "active").name).toBe("Hosted Farmhand");
  });

  it("derives active hosted Farmhand from live grants + settings, and shows Stopped with no name after revoke", () => {
    const NOW = 1_800_000_000n;
    const makeGrant = (patch: Partial<GrantView> = {}): GrantView => ({
      id: 1n,
      operator: HOSTED_OP,
      adapter: hedera.adapters[0].address,
      tokenIn: hedera.tokens[0].address,
      tokenOut: hedera.tokens[1].address,
      maxAmountPerTrade: 100_000_000n,
      totalBudget: 500_000_000n,
      spent: 0n,
      expiry: NOW + 86_400n,
      revoked: false,
      maxExecutionsPerWindow: 4,
      windowSeconds: 21_600,
      windowStart: 0n,
      executionsInWindow: 0,
      remaining: 4n,
      windowResetsAt: 0n,
      ...patch,
    });

    const tdSettings = describeCurrentSettingsState(hedera, { data: VERIFIED_TRENCH_DIGGER });
    const active = deriveVaultHostedFarmhand({
      config: hedera,
      state: { grants: [makeGrant({ id: 5n })], nowSeconds: NOW },
      settingsState: tdSettings,
    });
    expect(active.status).toBe("active");
    if (active.status === "active") {
      expect(active.identity.name).toBe("Trench Digger");
      expect(active.activeGrants.map((g) => g.id)).toEqual([5n]);
    }

    // Once revoked, even with stale verified Trench Digger settings on-chain, status is "stopped" with NO name.
    const stopped = deriveVaultHostedFarmhand({
      config: hedera,
      state: { grants: [makeGrant({ id: 5n, revoked: true })], nowSeconds: NOW },
      settingsState: tdSettings,
    });
    expect(stopped).toEqual({ status: "stopped", revokedCount: 1 });
    expect("identity" in stopped).toBe(false);

    // FarmMapScreen describeVaultOperators also renders "Stopped" with no Farmhand name when all grants are revoked.
    const mapStopped = describeVaultOperators(hedera, [], tdSettings, "resting", {
      totalGrants: 1,
      anyRevoked: true,
    });
    expect(mapStopped.label).toBe("Stopped");
    expect(mapStopped.isHosted).toBe(false);
    expect(mapStopped.label).not.toContain("Trench Digger");
    expect(mapStopped.label).not.toContain("Weathervane");
  });
});
