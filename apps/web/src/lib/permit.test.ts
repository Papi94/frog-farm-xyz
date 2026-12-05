import { describe, expect, it } from "vitest";
import { baseConfig, DEFAULT_MAX_FEED_AGE_SECONDS } from "@/config/chains";
import { applyPermitPreset, editPermitLimits, permitProtection, permitSentence, protectionText, readPermitLimits } from "./permit";
import { buildWizardSetup, initialWizardForm } from "./wizard";
const TEST_OPERATOR = "0x1111111111111111111111111111111111111111";
const TEST_ADAPTER = "0x2222222222222222222222222222222222222222";

describe("plain-language permits", () => {
  it("round-trips raw amounts and a non-preset window without dropping precision", () => {
    const limits = { maxAmountPerTrade: 123456789n, totalBudget: 987654321n, maxExecutionsPerWindow: 7, windowSeconds: 3731 };
    expect(readPermitLimits(editPermitLimits(limits, 8), 8)).toEqual(limits);
    expect(readPermitLimits(editPermitLimits({ ...limits, windowSeconds: 21600 }, 8), 8)?.windowSeconds).toBe(21600);
  });

  it("reads the exact built grant and distinguishes a disabled oracle check", () => {
    const form = initialWizardForm(baseConfig);
    form.adapter = TEST_ADAPTER;
    form.grant.operator = TEST_OPERATOR;
    applyPermitPreset(form, "Standard");
    const build = buildWizardSetup(form, { config: baseConfig, nowSeconds: 1_796_381_400n });
    expect(build.errors).toEqual([]);
    const grant = build.input!.grants[0];
    expect(permitSentence({
      name: "Weathervane", limits: grant, input: { symbol: "USDC", decimals: 6 },
      output: { symbol: "NVDAc" }, side: "buy", expiry: grant.expiry,
    })).toBe("Weathervane may buy NVDAc with up to 100 USDC per trade, spend up to 500 USDC in total, and make up to 4 trades in each 6-hour window, until 2027-01-03 10:50:00 UTC.");
    expect(permitSentence({
      name: "Weathervane", limits: grant, input: { symbol: "USDC", decimals: 6 },
      output: { symbol: "NVDAc" }, side: "buy", expiry: { days: "30", at: grant.expiry },
    })).toContain("for 30 days (until 2027-01-03 10:50:00 UTC).");
    const [first, second] = build.input!.tokens.map((token) => token.config);
    expect(protectionText(permitProtection(first, second))).toBe("Price check: up to 2% below Chainlink for the pair.");
    expect(permitProtection({ ...first, oracleCheckDisabled: true }, second)).toEqual({ kind: "unprotected" });
    expect(permitProtection(first)).toEqual({ kind: "unknown" });
  });

  it("fills three presets, preserves disabled directions, and never opts out of the oracle", () => {
    const form = initialWizardForm(baseConfig);
    form.grant.sell.enabled = false;
    const token = form.tokens.find((row) => row.include)!;
    token.disableOracle = token.confirmDisable = true;
    applyPermitPreset(form, "Careful");
    expect(form.grant.expiryDays).toBe("3");
    expect(form.grant.buy.maxExecutions).toBe("2");
    expect(form.grant.sell.enabled).toBe(false);
    expect(form.grant.sell.perTrade).toBe("0.25");
    expect(token).toMatchObject({ spreadBps: "100", maxAgeHours: String(DEFAULT_MAX_FEED_AGE_SECONDS / 3600), disableOracle: false, confirmDisable: false });
    applyPermitPreset(form, "Standard");
    expect(form.grant.buy).toMatchObject({ budget: "500", maxExecutions: "4", window: "6h" });
    applyPermitPreset(form, "Busy");
    expect(form.grant.buy).toMatchObject({ budget: "1000", maxExecutions: "4", window: "6h" });
  });
});
