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
import { fetchAllOperatorGrants, MAX_OPERATOR_GRANT_READS, OperatorGrantScanLimitError, type GrantView } from "./chainReads";
import {
  HOSTED_OPERATOR_CUSTOM_ERROR,
  checkHostedHireGuard,
  classifyEndedGrants,
  deriveVaultHostedFarmhand,
  describeCurrentSettingsState,
  formatPlanEnded,
  resolveHostedFarmhand,
} from "./currentSettingsState";
import { isLivePermit } from "./policy";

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
    // The hire form keeps rulebook codes out of the form; the verified settings show in Read the fine print.
    expect(hireHtml).toBe("");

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
      kind: "stopped",
      revokedCount: 1,
    });
    expect(mapStopped.label).toBe("Stopped");
    expect(mapStopped.art).toBe(art.permissionGate);
    expect(mapStopped.isHosted).toBe(false);
    expect(mapStopped.label).not.toContain("Trench Digger");
    expect(mapStopped.label).not.toContain("Weathervane");
  });

  it("uses the live-permit predicate (!revoked && expiry > now) so rate-limited and spent hosted grants stay live for the guard and Stop", () => {
    const NOW = 1_800_000_000n;
    const OTHER_OP = "0x000000000000000000000000000000000000beef" as Address;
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

    // Predicate edge cases
    expect(isLivePermit({ revoked: false, expiry: NOW + 1n }, NOW)).toBe(true);
    expect(isLivePermit({ revoked: false, expiry: NOW }, NOW)).toBe(false);
    expect(isLivePermit({ revoked: false, expiry: NOW - 1n }, NOW)).toBe(false);
    expect(isLivePermit({ revoked: true, expiry: NOW + 86_400n }, NOW)).toBe(false);

    const wvSettings = describeCurrentSettingsState(hedera, { data: VERIFIED_WEATHERVANE });

    // Rate-limited hosted grant (remaining === 0n, window still open) is STILL live.
    const rateLimitedGrant = makeGrant({
      id: 10n,
      remaining: 0n,
      executionsInWindow: 4,
      windowStart: NOW - 600n,
      windowResetsAt: NOW + 21_000n,
    });
    const rateLimitedState = deriveVaultHostedFarmhand({
      config: hedera,
      state: { grants: [rateLimitedGrant], nowSeconds: NOW },
      settingsState: wvSettings,
    });
    expect(rateLimitedState.status).toBe("active");
    if (rateLimitedState.status === "active") {
      expect(rateLimitedState.activeGrants.map((g) => g.id)).toEqual([10n]);
    }

    // Fully spent hosted grant (spent === totalBudget) is STILL live until revoked or expired.
    const spentGrant = makeGrant({
      id: 11n,
      spent: 500_000_000n,
      totalBudget: 500_000_000n,
    });
    const spentState = deriveVaultHostedFarmhand({
      config: hedera,
      state: { grants: [spentGrant], nowSeconds: NOW },
      settingsState: wvSettings,
    });
    expect(spentState.status).toBe("active");
    if (spentState.status === "active") {
      expect(spentState.activeGrants.map((g) => g.id)).toEqual([11n]);
    }

    // Stop revokes EVERY live hosted grant (normal + rate-limited + spent), excluding expired, revoked, and non-hosted.
    const mixed = deriveVaultHostedFarmhand({
      config: hedera,
      state: {
        grants: [
          makeGrant({ id: 12n }), // normal live
          rateLimitedGrant, // live, rate-limited
          spentGrant, // live, spent
          makeGrant({ id: 9n, expiry: NOW }), // expired at boundary
          makeGrant({ id: 8n, expiry: NOW - 10n }), // expired
          makeGrant({ id: 7n, revoked: true }), // revoked
          makeGrant({ id: 6n, operator: OTHER_OP }), // outside operator
        ],
        nowSeconds: NOW,
      },
      settingsState: wvSettings,
    });
    expect(mixed.status).toBe("active");
    if (mixed.status === "active") {
      expect(mixed.activeGrants.map((g) => g.id)).toEqual([12n, 10n, 11n]);
    }

    // Both rate-limited and spent hosted grants block a second hosted hire.
    expect(
      checkHostedHireGuard({
        farmhand: "trench-digger",
        effectiveOperator: HOSTED_OP,
        hostedOperator: HOSTED_OP,
        hostedGrantsComplete: true,
        hostedFarmhand: rateLimitedState,
      }),
    ).toMatchObject({ blocked: true, kind: "already-hired" });
    expect(
      checkHostedHireGuard({
        farmhand: "trench-digger",
        effectiveOperator: HOSTED_OP,
        hostedOperator: HOSTED_OP,
        hostedGrantsComplete: true,
        hostedFarmhand: spentState,
      }),
    ).toMatchObject({ blocked: true, kind: "already-hired" });
  });

  it("blocks custom drafts targeting the hosted operator and holds hosted hires while older grants are incomplete", () => {
    const OTHER_OP = "0x000000000000000000000000000000000000beef" as Address;
    const noneHosted = { status: "none" as const };

    // Custom path targeting hosted operator is rejected even when no hosted Farmhand is active yet.
    expect(
      checkHostedHireGuard({
        farmhand: "custom",
        effectiveOperator: HOSTED_OP.toLowerCase() as Address,
        hostedOperator: HOSTED_OP,
        hostedGrantsComplete: true,
        hostedFarmhand: noneHosted,
      }),
    ).toEqual({
      blocked: true,
      kind: "hosted-as-custom",
      reason: HOSTED_OPERATOR_CUSTOM_ERROR,
    });

    // Incomplete grant read holds hosted hires (loading and error), but does not block an outside custom operator.
    expect(
      checkHostedHireGuard({
        farmhand: "weathervane",
        effectiveOperator: HOSTED_OP,
        hostedOperator: HOSTED_OP,
        hostedGrantsComplete: false,
        hostedGrantsLoading: true,
        hostedFarmhand: noneHosted,
      }),
    ).toMatchObject({ blocked: true, kind: "grants-incomplete" });

    expect(
      checkHostedHireGuard({
        farmhand: "trench-digger",
        effectiveOperator: HOSTED_OP,
        hostedOperator: HOSTED_OP,
        hostedGrantsComplete: false,
        hostedGrantsError: "RPC timeout",
        hostedFarmhand: noneHosted,
      }),
    ).toEqual({
      blocked: true,
      kind: "grants-incomplete",
      reason: "Could not check all permissions on this vault: RPC timeout. Try again before hiring.",
    });

    expect(
      checkHostedHireGuard({
        farmhand: "custom",
        effectiveOperator: OTHER_OP,
        hostedOperator: HOSTED_OP,
        hostedGrantsComplete: false,
        hostedGrantsLoading: true,
        hostedFarmhand: noneHosted,
      }),
    ).toEqual({ blocked: false });
  });

  it.each([false, true])("bounds the hosted grant scan before allowing a hire, over limit: %s", async (overLimit) => {
    const nextGrantId = BigInt(MAX_OPERATOR_GRANT_READS) + (overLimit ? 2n : 1n);
    const calls: bigint[] = [];
    const client = {
      getBlock: async () => ({ timestamp: 1000n }),
      readContract: async ({ functionName, args }: { functionName: string; args?: readonly bigint[] }) => {
        if (functionName === "nextGrantId") return nextGrantId;
        if (functionName === "grantInvalidated") return false;
        if (functionName !== "getGrant") throw new Error("Unexpected read");
        calls.push(args![0]);
        return { operator: "0x000000000000000000000000000000000000beef" };
      },
    } as unknown as Parameters<typeof fetchAllOperatorGrants>[0];
    const request = fetchAllOperatorGrants(client, hedera.tokens[0].address, HOSTED_OP, { pageSize: 1000 });
    if (!overLimit) {
      await expect(request).resolves.toMatchObject({ grants: [], nextGrantId });
      expect(calls).toHaveLength(MAX_OPERATOR_GRANT_READS);
      expect(calls.at(-1)).toBe(1n);
      return;
    }

    await expect(request).rejects.toThrow(OperatorGrantScanLimitError);
    expect(calls).toHaveLength(0);
    const error = await request.catch((reason: unknown) => reason);
    expect(checkHostedHireGuard({
      farmhand: "trench-digger", effectiveOperator: HOSTED_OP, hostedOperator: HOSTED_OP,
      hostedGrantsComplete: false, hostedGrantsError: (error as Error).message, hostedFarmhand: { status: "none" },
    })).toMatchObject({ blocked: true, kind: "grants-incomplete",
      reason: expect.stringContaining("This vault has more than " + MAX_OPERATOR_GRANT_READS + " permissions"),
    });
  });

  it("pages through all grant ids with fetchAllOperatorGrants to find older live hosted grants beyond the 50-grant window", async () => {
    const VAULT = "0x2222222222222222222222222222222222222222" as Address;
    const OTHER_OP = "0x000000000000000000000000000000000000beef" as Address;
    const NOW = 1_800_000_000n;

    const rawById = new Map<bigint, Omit<GrantView, "id" | "remaining" | "windowResetsAt">>([
      [
        1n,
        {
          operator: HOSTED_OP,
          adapter: hedera.adapters[0].address,
          tokenIn: hedera.tokens[0].address,
          tokenOut: hedera.tokens[1].address,
          maxAmountPerTrade: 50_000_000n,
          totalBudget: 100_000_000n,
          spent: 100_000_000n, // spent, still live
          expiry: NOW + 86_400n,
          revoked: false,
          maxExecutionsPerWindow: 4,
          windowSeconds: 21_600,
          windowStart: 0n,
          executionsInWindow: 0,
        },
      ],
      [
        2n,
        {
          operator: OTHER_OP,
          adapter: hedera.adapters[0].address,
          tokenIn: hedera.tokens[0].address,
          tokenOut: hedera.tokens[1].address,
          maxAmountPerTrade: 50_000_000n,
          totalBudget: 100_000_000n,
          spent: 0n,
          expiry: NOW + 86_400n,
          revoked: false,
          maxExecutionsPerWindow: 4,
          windowSeconds: 21_600,
          windowStart: 0n,
          executionsInWindow: 0,
        },
      ],
      [
        3n,
        {
          operator: HOSTED_OP,
          adapter: hedera.adapters[0].address,
          tokenIn: hedera.tokens[0].address,
          tokenOut: hedera.tokens[1].address,
          maxAmountPerTrade: 50_000_000n,
          totalBudget: 100_000_000n,
          spent: 0n,
          expiry: NOW - 100n, // expired
          revoked: false,
          maxExecutionsPerWindow: 4,
          windowSeconds: 21_600,
          windowStart: 0n,
          executionsInWindow: 0,
        },
      ],
      [
        4n,
        {
          operator: OTHER_OP,
          adapter: hedera.adapters[0].address,
          tokenIn: hedera.tokens[0].address,
          tokenOut: hedera.tokens[1].address,
          maxAmountPerTrade: 50_000_000n,
          totalBudget: 100_000_000n,
          spent: 0n,
          expiry: NOW + 86_400n,
          revoked: false,
          maxExecutionsPerWindow: 4,
          windowSeconds: 21_600,
          windowStart: 0n,
          executionsInWindow: 0,
        },
      ],
      [
        5n,
        {
          operator: HOSTED_OP,
          adapter: hedera.adapters[0].address,
          tokenIn: hedera.tokens[0].address,
          tokenOut: hedera.tokens[1].address,
          maxAmountPerTrade: 50_000_000n,
          totalBudget: 100_000_000n,
          spent: 0n,
          expiry: NOW + 86_400n,
          revoked: true, // revoked
          maxExecutionsPerWindow: 4,
          windowSeconds: 21_600,
          windowStart: 0n,
          executionsInWindow: 0,
        },
      ],
    ]);

    const getGrantCalls: bigint[] = [];
    const remainingCalls: bigint[] = [];
    const mockClient = {
      getBlock: async () => ({ timestamp: NOW }),
      readContract: async ({ functionName, args }: { functionName: string; args?: readonly unknown[] }) => {
        if (functionName === "nextGrantId") return 6n;
        if (functionName === "grantInvalidated") return false;
        if (functionName === "getGrant") {
          const id = args![0] as bigint;
          getGrantCalls.push(id);
          return rawById.get(id)!;
        }
        if (functionName === "executionsRemaining") {
          const id = args![0] as bigint;
          remainingCalls.push(id);
          return [4n, 0n] as const;
        }
        throw new Error(`Unexpected call: ${functionName}`);
      },
    };

    const result = await fetchAllOperatorGrants(
      mockClient as unknown as Parameters<typeof fetchAllOperatorGrants>[0],
      VAULT,
      HOSTED_OP,
      { pageSize: 2 },
    );

    expect(result.nextGrantId).toBe(6n);
    expect(result.nowSeconds).toBe(NOW);
    expect(getGrantCalls).toEqual([5n, 4n, 3n, 2n, 1n]);
    // Only queries executionsRemaining for grants matching the hosted operator.
    expect(remainingCalls).toEqual([5n, 3n, 1n]);
    expect(result.grants.map((g) => g.id)).toEqual([5n, 3n, 1n]);

    const derived = deriveVaultHostedFarmhand({
      config: hedera,
      state: { grants: result.grants, nowSeconds: result.nowSeconds },
      settingsState: describeCurrentSettingsState(hedera, { data: VERIFIED_WEATHERVANE }),
    });
    expect(derived.status).toBe("active");
    if (derived.status === "active") {
      expect(derived.activeGrants.map((g) => g.id)).toEqual([1n]);
    }
  });

  it("distinguishes expired-only vaults from revoked vaults with Plan ended on <date> and fieldRest art", () => {
    const ENDED_AT = 1_799_107_200n; // 2027-01-05T00:00:00Z
    const NOW = ENDED_AT + 3_600n;
    const makeGrant = (patch: Partial<GrantView> = {}): GrantView => ({
      id: 1n,
      operator: HOSTED_OP,
      adapter: hedera.adapters[0].address,
      tokenIn: hedera.tokens[0].address,
      tokenOut: hedera.tokens[1].address,
      maxAmountPerTrade: 100_000_000n,
      totalBudget: 500_000_000n,
      spent: 0n,
      expiry: ENDED_AT,
      revoked: false,
      maxExecutionsPerWindow: 4,
      windowSeconds: 21_600,
      windowStart: 0n,
      executionsInWindow: 0,
      remaining: 4n,
      windowResetsAt: 0n,
      ...patch,
    });

    const expectedLabel = formatPlanEnded(ENDED_AT);
    expect(expectedLabel).toBe("Plan ended on Jan 5, 2027");

    const wvSettings = describeCurrentSettingsState(hedera, { data: VERIFIED_WEATHERVANE });
    const expiredGrants = [
      makeGrant({ id: 1n, expiry: ENDED_AT - 86_400n }),
      makeGrant({ id: 2n, expiry: ENDED_AT }),
    ];

    const hostedExpired = deriveVaultHostedFarmhand({
      config: hedera,
      state: { grants: expiredGrants, nowSeconds: NOW },
      settingsState: wvSettings,
    });
    expect(hostedExpired).toEqual({ status: "expired", expiredCount: 2, endedAt: ENDED_AT });

    const ended = classifyEndedGrants(expiredGrants, NOW);
    expect(ended).toEqual({ kind: "expired", expiredCount: 2, endedAt: ENDED_AT });

    const mapExpired = describeVaultOperators(hedera, [], wvSettings, "resting", ended);
    expect(mapExpired.label).toBe(expectedLabel);
    expect(mapExpired.label).not.toContain("Stopped");
    expect(mapExpired.art).toBe(art.fieldRest);
    expect(mapExpired.isHosted).toBe(false);

    // Mixed history follows the newest grant id.
    expect(
      classifyEndedGrants(
        [makeGrant({ id: 1n, expiry: ENDED_AT }), makeGrant({ id: 2n, revoked: true })],
        NOW,
      ),
    ).toEqual({ kind: "stopped", revokedCount: 1 });
    expect(
      classifyEndedGrants(
        [makeGrant({ id: 1n, revoked: true }), makeGrant({ id: 2n, expiry: ENDED_AT })],
        NOW,
      ),
    ).toEqual({ kind: "expired", expiredCount: 1, endedAt: ENDED_AT });
  });

  it("never misnames live grants after a revoked settings tx and derives Trench Digger selling copy from signed exit", () => {
    const NOW = 1_800_000_000n;
    const makeGrant = (id: bigint): GrantView => ({
      id,
      operator: HOSTED_OP,
      adapter: hedera.adapters[0].address,
      tokenIn: hedera.tokens[0].address,
      tokenOut: hedera.tokens[1].address,
      maxAmountPerTrade: 50_000_000n,
      totalBudget: 200_000_000n,
      spent: 0n,
      expiry: NOW + 86_400n,
      revoked: false,
      maxExecutionsPerWindow: 4,
      windowSeconds: 21_600,
      windowStart: 0n,
      executionsInWindow: 0,
      remaining: 4n,
      windowResetsAt: 0n,
    });

    // Revoked Trench Digger tx (grant #5) must NOT label live grants #1-#4 as Trench Digger.
    const revokedTdSettings = describeCurrentSettingsState(hedera, {
      data: { ...VERIFIED_TRENCH_DIGGER, grantIds: [5n] },
    });
    const withoutSummary = deriveVaultHostedFarmhand({
      config: hedera,
      state: { grants: [makeGrant(1n), makeGrant(2n), makeGrant(3n), makeGrant(4n)], nowSeconds: NOW },
      settingsState: revokedTdSettings,
    });
    expect(withoutSummary.status).toBe("active");
    if (withoutSummary.status === "active") {
      expect(withoutSummary.identity.name).toBe("Hosted Farmhand");
      expect(withoutSummary.identity.farmhand).toBeUndefined();
    }

    // Verified summaryPlan matching live grants #1-#4 correctly names Weathervane.
    const withSummary = deriveVaultHostedFarmhand({
      config: hedera,
      state: { grants: [makeGrant(1n), makeGrant(2n), makeGrant(3n), makeGrant(4n)], nowSeconds: NOW },
      settingsState: revokedTdSettings,
      summaryPlan: {
        kind: "hosted",
        farmhand: "weathervane",
        settingsStatus: "verified",
        grants: [{ grantId: "1" }, { grantId: "2" }, { grantId: "3" }, { grantId: "4" }],
      },
    });
    expect(withSummary.status).toBe("active");
    if (withSummary.status === "active") {
      expect(withSummary.identity.name).toBe("Weathervane");
      expect(withSummary.identity.farmhand).toBe("weathervane");
    }

    // Signed Trench Digger v2 take-profit plan must describe take-profit selling, never "never sells".
    const tdTakeProfit = describeCurrentSettingsState(hedera, {
      data: {
        ...VERIFIED_TRENCH_DIGGER,
        settings: {
          schemaVersion: "2",
          farmhand: "trench-digger",
          rulebook: "trench-digger-2.0.0",
          chainId: 296,
          stable: "0x600d1f5c7116e9b9001fd8d633446f902c8be5fb",
          assets: ["0x9a65dcb03d3e1fbf2d4608f35fb126d8d98171e1"],
          triggers: [{ kind: "drop24hPct", pct: 3 }],
          buySize: "50",
          cooldownHours: 12,
          maxBuysPerDay: 2,
          priceSource: "coinbase",
          maxSourceGapPct: 2,
          newsGate: "on",
          exit: { mode: "takeProfit", upPct: 10, sellSharePct: 50, after: "stop" },
        },
      },
    });
    const tdTpIdentity = resolveHostedFarmhand(tdTakeProfit, "active");
    expect(tdTpIdentity.howItDecidesBody).toContain("Sells 50% of what it bought once it is up 10% on cost, then stops buying.");
    expect(tdTpIdentity.howItDecidesBody.toLowerCase()).not.toContain("never sells");
  });
});
