import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { PRICE_CHECK_OFF_DETAIL, priceCheckSentence, trenchDiggerPaceSentence, vaultTradeLimitSentence } from "@/components/HireWorkspace";
import { ChainLabel, OwnerNote } from "@/components/ui";
import { buildSettingsTransaction } from "@/farmhands/settings/transaction";
import { describeHireTransaction, HIRE_SUMMARY_FALLBACK } from "@/lib/hireCallSummary";
import { encodeMulticall, encodePriceFloor, encodeRevoke, encodeSetAdapter } from "@/lib/vaultCalls";
import { HOME_AGENTS_LINE, HOME_LEAD, HOME_PROMISE, HOME_RISK_LINE, SHARE_DESCRIPTION } from "@/lib/homeCopy";
import { deriveJourney } from "@/lib/journey";
import { protectionText } from "@/lib/permit";
import { WEATHERVANE_STEPS } from "@/lib/farmhandRoster";

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel: string) => readFileSync(path.join(SRC, rel), "utf8");

describe("slop review: page copy", () => {
  it("titles /configure How Weathervane works and keeps it from overclaiming", () => {
    expect(read("app/(app)/configure/page.tsx")).toContain('title: "How Weathervane works · Frog Farm"');
    const screen = read("screens/ConfigureScreen.tsx");
    expect(screen).toContain("Weathervane follows rules, not predictions. Your vault checks every trade.");
    expect(screen).toContain("Today: test Bitcoin on Hedera testnet and Base Sepolia.");
    expect(screen).toContain("Hire Weathervane");
    expect(screen).not.toMatch(/signal score|strategy family|Working instructions|tokenized stocks|BTC and ETH|FOUR-STEP/i);
    // One hire button, at the bottom of the steps.
    expect(screen.match(/Hire Weathervane/g)).toHaveLength(1);
    // The decision model is optional and off by default.
    expect(WEATHERVANE_STEPS.map((step) => step.body).join(" ")).toContain("Off by default.");
  });

  it("keeps How Weathervane decides on /configure only", () => {
    expect(read("screens/FarmhandsScreen.tsx")).not.toContain("WEATHERVANE_STEPS");
    expect(read("screens/ConfigureScreen.tsx")).toContain("WEATHERVANE_STEPS");
  });

  it("names the hire form Hire in the tab title", () => {
    expect(read("app/(app)/permissions/page.tsx")).toContain('title: "Hire · Frog Farm"');
  });

  it("uses one promise for the home H1 and the page title, with the risk line and a single AI mention", () => {
    expect(HOME_PROMISE).toBe("Let an agent trade for you. It can never run off with your money.");
    const layout = read("app/layout.tsx");
    expect(layout).toContain("title: `Frog Farm · ${HOME_PROMISE}`");
    expect(layout).toContain("openGraph");
    expect(SHARE_DESCRIPTION).toBe("Agents trade from your own vault, only inside limits you sign. Live on Hedera testnet and Base Sepolia.");
    expect(HOME_RISK_LINE).toBe("Agents can lose money. Your vault limits how much.");
    const landing = [HOME_PROMISE, HOME_LEAD, HOME_AGENTS_LINE, HOME_RISK_LINE].join(" ");
    expect(landing.match(/\bAI\b/g)).toHaveLength(1);
    expect(landing).toContain("Farmhands are ready-made, automated trading agents we run for you.");
    expect(landing).not.toMatch(/[()—–]/);
  });

  it("labels step 4 of the setup bar with the limits", () => {
    const journey = deriveJourney({ deployed: true, connected: false, vaults: [], states: [] });
    expect(journey.steps.map((step) => step.label)).toEqual([
      "Connect wallet",
      "Create vault",
      "Deposit funds",
      "Add an agent and sign its limits",
    ]);
  });

  it("states owner powers in one plain sentence and marks undeployed networks Not deployed", () => {
    const note = renderToStaticMarkup(createElement(OwnerNote));
    expect(note).toContain("Only your wallet can withdraw, change limits or stop an agent.");
    expect(note).not.toMatch(/operator|grants|adapters/i);
    expect(renderToStaticMarkup(createElement(ChainLabel, { name: "Base", future: true }))).toContain("Not deployed");
    expect(renderToStaticMarkup(createElement(ChainLabel, { name: "Base", future: true }))).not.toContain("Coming soon");
  });

  it("moves Settings internals behind Technical details", () => {
    const settings = read("screens/SettingsScreen.tsx");
    const details = settings.slice(settings.indexOf("<summary>Technical details</summary>"));
    expect(details).toContain('"Log scan"');
    expect(details).toContain('"Scan request limit"');
    expect(settings).toContain("Not used on testnet");
    expect(settings).toContain("Alerts only for your own vaults, after the trade is confirmed.");
  });
});

describe("slop review: one pace and one price check on the hire page", () => {
  it("splits the Farmhand's own pace from the vault's signed limit", () => {
    expect(trenchDiggerPaceSentence(2, 12, false)).toBe("Trench Digger's rule: at most 2 buys a day, 12 hours apart.");
    expect(trenchDiggerPaceSentence(1, 0, true)).toBe("Trench Digger's rule: at most 1 buy a day for each coin.");
    expect(vaultTradeLimitSentence({ buys: 4, windowHours: 6, perCoin: false })).toBe(
      "Your vault's hard limit: 4 buys in each 6-hour window.",
    );
    expect(vaultTradeLimitSentence({ buys: 4, sells: 2, windowHours: 6, perCoin: true })).toBe(
      "Your vault's hard limit: 4 buys and 2 sells in each 6-hour window for each coin.",
    );
  });

  it("states the price check as the pair total with the per-token detail, everywhere", () => {
    const pair = { stableSymbol: "tUSDC", assetSymbol: "tWBTC", stableBps: 100, assetBps: 100, pairBps: 200, checkOff: false };
    expect(priceCheckSentence([pair])).toBe("Price check: up to 2% below Chainlink for the pair. That is 1% per token.");
    expect(priceCheckSentence([{ ...pair, assetBps: 50, pairBps: 150 }])).toBe(
      "Price check: up to 1.5% below Chainlink for the pair. That is 1% for tUSDC and 0.5% for tWBTC.",
    );
    // A pair with the check off never shows a Chainlink percentage, and an empty list never claims the check is on.
    const off = priceCheckSentence([{ ...pair, checkOff: true }]);
    expect(off).toBe(`Price check: off for tUSDC and tWBTC. ${PRICE_CHECK_OFF_DETAIL}`);
    expect(off).not.toMatch(/below Chainlink|\d%/);
    const mixed = priceCheckSentence([pair, { ...pair, assetSymbol: "tWETH", checkOff: true }]);
    expect(mixed).toContain("Price check: up to 2% below Chainlink for the pair. That is 1% per token.");
    expect(mixed).toContain("Price check: off for tUSDC and tWETH.");
    expect(priceCheckSentence([])).not.toMatch(/\bon\b/);
    // The vault's Permissions tab uses the same pair figure.
    expect(protectionText({ kind: "protected", spreadBps: 200 })).toBe("Price check: up to 2% below Chainlink for the pair.");
  });
});

describe("hire call summary", () => {
  const vault = "0xc9Ba16C1BE988E2D541948dcc09f68B096872E25" as const;
  const adapter = "0x00000000000000000000000000000000000000c3" as const;
  const settings = { farmhand: "trench-digger", note: "fixture" };
  const tx = buildSettingsTransaction(vault, [
    { functionName: "revoke", data: encodeRevoke([2n, 5n, 7n]) },
    { functionName: "setAdapter", data: encodeSetAdapter(adapter, true) },
  ], settings);
  const expected = { vault, settingsHash: tx.settingsHash };
  const good = "One call to your own vault: stop 3 old permissions and enable the swap adapter. It also records the Farmhand settings. No token approval. No ownership change. No value sent.";

  it("describes the exact request only when target, value, calls and settings all check out", () => {
    expect(describeHireTransaction({ to: vault, data: tx.data }, expected)).toBe(good);
    expect(describeHireTransaction({ to: vault, value: 0n, data: tx.data }, expected)).toBe(good);
  });

  it("falls back for a foreign target", () => {
    expect(describeHireTransaction({ to: adapter, data: tx.data }, expected)).toBe(HIRE_SUMMARY_FALLBACK);
  });

  it("falls back for a nonzero value", () => {
    expect(describeHireTransaction({ to: vault, value: 1n, data: tx.data }, expected)).toBe(HIRE_SUMMARY_FALLBACK);
  });

  it("falls back when the settings suffix is missing or is not the signed settings", () => {
    expect(describeHireTransaction({ to: vault, data: encodeMulticall(tx.inner) }, expected)).toBe(HIRE_SUMMARY_FALLBACK);
    const other = buildSettingsTransaction(vault, tx.calls, { ...settings, note: "other" });
    expect(describeHireTransaction({ to: vault, data: other.data }, expected)).toBe(HIRE_SUMMARY_FALLBACK);
  });

  it("falls back for any inner call outside the owner setup calls, and for a call that is not a multicall", () => {
    const floor = buildSettingsTransaction(vault, [{ functionName: "grant", data: encodePriceFloor(1n, 10n) }], settings);
    expect(describeHireTransaction({ to: vault, data: floor.data }, { vault, settingsHash: floor.settingsHash })).toBe(HIRE_SUMMARY_FALLBACK);
    expect(describeHireTransaction({ to: vault, data: "0xdeadbeef" }, expected)).toBe(HIRE_SUMMARY_FALLBACK);
  });
});

describe("docs for developers", () => {
  it("describes the grant with the contract's own field names", () => {
    const vaultDoc = readFileSync(path.join(SRC, "../content/docs/your-vault.md"), "utf8");
    const dev = vaultDoc.slice(vaultDoc.indexOf("## For developers"), vaultDoc.indexOf("## Live networks"));
    const contract = readFileSync(path.join(SRC, "../../../contracts/src/FrogVault.sol"), "utf8");
    for (const field of ["maxAmountPerTrade", "totalBudget", "maxExecutionsPerWindow", "windowSeconds", "expiry", "maxSpreadBps", "minAmountOut"]) {
      expect(dev).toContain(`\`${field}\``);
      expect(contract).toContain(field);
    }
    expect(contract).toContain("uint256(cIn.maxSpreadBps) + cOut.maxSpreadBps");
    // The minimum output is the larger of the operator's minimum and the floor, never zero.
    expect(contract).toContain("uint256 minOut = operatorMin > floor ? operatorMin : floor;");
    expect(contract).toContain("if (!oracleChecked && operatorMin == 0) revert MinOutputRequired();");
    expect(contract).toContain("if (requireOracle && s.oracleCheckDisabled) revert OracleCheckRequired(token);");
    expect(dev).toContain("A vault deployed with `requireOracle` refuses to turn the check off.");
    expect(dev).toContain("less the sum of both tokens' `maxSpreadBps`");
    expect(dev).not.toMatch(/[()—–]/);
  });
});
