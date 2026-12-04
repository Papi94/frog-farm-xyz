import { concatHex, decodeFunctionData, type Address } from "viem";
import { expect, it, vi } from "vitest";
import { frogVaultAbi } from "@/abi";
import { encodeMulticall, encodeSetAdapter } from "@/lib/vaultCalls";
import { encodeSettingsSuffix } from "./suffix";
import { buildSettingsOnlyTransaction, decodeSettingsTransaction, simulateSettingsTransaction } from "./transaction";

const vault: Address = "0x1111111111111111111111111111111111111111";
const owner: Address = "0x2222222222222222222222222222222222222222";
const adapter: Address = "0x3333333333333333333333333333333333333333";

it("simulates and decodes the exact suffixed settings-only owner transaction", async () => {
  const settings = { rulebook: "steady-buyer/1", notes: "Funds stay in the vault." };
  const review = buildSettingsOnlyTransaction(vault, adapter, settings);
  expect(review.inner).toEqual([encodeSetAdapter(adapter, true)]);
  expect(review.data).toBe(concatHex([encodeMulticall(review.inner), review.dataSuffix]));
  expect(decodeFunctionData({ abi: frogVaultAbi, data: review.data })).toEqual({
    functionName: "multicall", args: [review.inner],
  });
  expect(decodeSettingsTransaction(review.data)).toMatchObject({ value: settings, settingsHash: review.settingsHash });
  const call = vi.fn().mockResolvedValue({});
  await simulateSettingsTransaction({ call }, owner, review);
  expect(call).toHaveBeenCalledExactlyOnceWith({ account: owner, to: vault, data: review.data });
});

it("rejects an owner-looking suffix on a permissionless empty multicall", () => {
  const { dataSuffix } = encodeSettingsSuffix({ notes: "untrusted" });
  expect(() => decodeSettingsTransaction(concatHex([encodeMulticall([]), dataSuffix]))).toThrow("vault owner");
});
