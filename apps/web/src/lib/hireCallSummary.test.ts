import { describe, expect, it } from "vitest";
import { buildSettingsTransaction } from "@/farmhands/settings/transaction";
import { describeHireTransaction, HIRE_SUMMARY_FALLBACK } from "@/lib/hireCallSummary";
import { encodeMulticall, encodePriceFloor, encodeRevoke, encodeSetAdapter } from "@/lib/vaultCalls";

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
