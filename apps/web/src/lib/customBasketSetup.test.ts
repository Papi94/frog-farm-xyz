import type { Address } from "viem";
import { describe, expect, it } from "vitest";
import { getChainConfig, type TokenInfo } from "@/config/chains";
import type { VaultState } from "./chainReads";
import { buildCustomBasketSetup, validateCustomOperatorAddress } from "./customBasketSetup";
import { HOSTED_OPERATOR_CUSTOM_ERROR } from "./currentSettingsState";
import { createInitialHireDraft } from "./hireSettings";
import { initialWizardForm } from "./wizard";

const OWNER = "0x1111111111111111111111111111111111111111" as Address;
const VAULT = "0x2222222222222222222222222222222222222222" as Address;
const OPERATOR = "0x3333333333333333333333333333333333333333" as Address;
const SECOND_TOKEN: TokenInfo = {
  symbol: "tWETH",
  name: "Test WETH",
  address: "0x4444444444444444444444444444444444444444",
  decimals: 18,
  kind: "test",
};

const hedera = getChainConfig(296)!;

const emptyVault: VaultState = {
  address: VAULT,
  owner: OWNER,
  nextGrantId: 1n,
  grants: [],
  omittedGrants: 0n,
  tokens: [],
  adapters: [],
  nowSeconds: 1_000n,
};

describe("buildCustomBasketSetup confirmation gates", () => {
  it("requires explicit confirmation for spreads above 100 bps and oracle opt-out on 1-asset custom setup", () => {
    const draft = createInitialHireDraft({
      farmhand: "custom",
      stable: hedera.tokens[0],
      initialAssets: [hedera.tokens[1]],
    });
    const highSpread = initialWizardForm(hedera);
    highSpread.tokens[1].spreadBps = "150";

    const rejectedSpread = buildCustomBasketSetup({
      config: hedera,
      state: emptyVault,
      account: OWNER,
      operator: OPERATOR,
      draft,
      advancedForm: highSpread,
      advancedConfirmed: false,
      nowSeconds: 1_000n,
    });
    expect(rejectedSpread.input).toBeUndefined();
    expect(rejectedSpread.errors.some((e) => e.includes("Confirm Advanced price settings"))).toBe(true);

    const confirmedSpread = buildCustomBasketSetup({
      config: hedera,
      state: emptyVault,
      account: OWNER,
      operator: OPERATOR,
      draft,
      advancedForm: highSpread,
      advancedConfirmed: true,
      nowSeconds: 1_000n,
    });
    expect(confirmedSpread.errors).toEqual([]);
    expect(confirmedSpread.input).toBeDefined();

    const unconfirmedOracle = initialWizardForm(hedera);
    unconfirmedOracle.tokens[1].disableOracle = true;
    unconfirmedOracle.tokens[1].confirmDisable = false;

    const rejectedOracle = buildCustomBasketSetup({
      config: hedera,
      state: emptyVault,
      account: OWNER,
      operator: OPERATOR,
      draft,
      advancedForm: unconfirmedOracle,
      advancedConfirmed: false,
      nowSeconds: 1_000n,
    });
    expect(rejectedOracle.input).toBeUndefined();
    expect(rejectedOracle.errors.some((e) => e.includes("confirm disabling the Chainlink price check"))).toBe(true);

    unconfirmedOracle.tokens[1].confirmDisable = true;
    const confirmedOracle = buildCustomBasketSetup({
      config: hedera,
      state: emptyVault,
      account: OWNER,
      operator: OPERATOR,
      draft,
      advancedForm: unconfirmedOracle,
      advancedConfirmed: false,
      nowSeconds: 1_000n,
    });
    expect(confirmedOracle.errors).toEqual([]);
    expect(confirmedOracle.input).toBeDefined();
  });

  it("requires explicit confirmation for spreads above 100 bps and oracle opt-out on multi-asset custom setup", () => {
    const draft = createInitialHireDraft({
      farmhand: "custom",
      stable: hedera.tokens[0],
      initialAssets: [hedera.tokens[1], SECOND_TOKEN],
    });
    const baseAdv = initialWizardForm(hedera);
    baseAdv.tokens.push({
      address: SECOND_TOKEN.address,
      symbol: SECOND_TOKEN.symbol,
      decimals: SECOND_TOKEN.decimals,
      include: true,
      feed: hedera.feeds[1].address,
      spreadBps: "100",
      maxAgeHours: "25",
      disableOracle: false,
      confirmDisable: false,
    });

    const highSpread = structuredClone(baseAdv);
    highSpread.tokens[2].spreadBps = "200";
    expect(
      buildCustomBasketSetup({
        config: hedera,
        state: emptyVault,
        account: OWNER,
        operator: OPERATOR,
        draft,
        advancedForm: highSpread,
        advancedConfirmed: false,
        nowSeconds: 1_000n,
      }).errors.some((e) => e.includes("Confirm Advanced price settings")),
    ).toBe(true);
    expect(
      buildCustomBasketSetup({
        config: hedera,
        state: emptyVault,
        account: OWNER,
        operator: OPERATOR,
        draft,
        advancedForm: highSpread,
        advancedConfirmed: true,
        nowSeconds: 1_000n,
      }).errors,
    ).toEqual([]);

    const unconfirmedOracle = structuredClone(baseAdv);
    unconfirmedOracle.tokens[2].disableOracle = true;
    unconfirmedOracle.tokens[2].confirmDisable = false;
    expect(
      buildCustomBasketSetup({
        config: hedera,
        state: emptyVault,
        account: OWNER,
        operator: OPERATOR,
        draft,
        advancedForm: unconfirmedOracle,
        advancedConfirmed: false,
        nowSeconds: 1_000n,
      }).errors.some((e) => e.includes("confirm disabling the Chainlink price check")),
    ).toBe(true);

    unconfirmedOracle.tokens[2].confirmDisable = true;
    const ok = buildCustomBasketSetup({
      config: hedera,
      state: emptyVault,
      account: OWNER,
      operator: OPERATOR,
      draft,
      advancedForm: unconfirmedOracle,
      advancedConfirmed: false,
      nowSeconds: 1_000n,
    });
    expect(ok.errors).toEqual([]);
    expect(ok.input?.grants).toHaveLength(4);
  });

  it("rejects the configured hosted operator on the custom operator path", () => {
    const hostedOp = hedera.farmhandOperator!;
    expect(
      validateCustomOperatorAddress({
        rawAddress: hostedOp,
        vault: VAULT,
        account: OWNER,
        hostedOperator: hostedOp,
      }),
    ).toEqual({
      valid: false,
      isHostedOperator: true,
      error: HOSTED_OPERATOR_CUSTOM_ERROR,
    });

    expect(
      validateCustomOperatorAddress({
        rawAddress: hostedOp.toLowerCase(),
        vault: VAULT,
        account: OWNER,
        hostedOperator: hostedOp,
      }),
    ).toEqual({
      valid: false,
      isHostedOperator: true,
      error: "This is Frog Farm's own Farmhand address. Hire a Farmhand instead.",
    });

    expect(
      validateCustomOperatorAddress({
        rawAddress: OPERATOR,
        vault: VAULT,
        account: OWNER,
        hostedOperator: hostedOp,
      }),
    ).toEqual({ valid: true, address: OPERATOR });

    const draft = createInitialHireDraft({
      farmhand: "custom",
      stable: hedera.tokens[0],
      initialAssets: [hedera.tokens[1]],
    });
    const blocked = buildCustomBasketSetup({
      config: hedera,
      state: emptyVault,
      account: OWNER,
      operator: hostedOp,
      draft,
      advancedForm: initialWizardForm(hedera),
      advancedConfirmed: false,
      nowSeconds: 1_000n,
    });
    expect(blocked.input).toBeUndefined();
    expect(blocked.errors).toEqual([HOSTED_OPERATOR_CUSTOM_ERROR]);
  });
});
