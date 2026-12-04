import { concatHex, decodeFunctionData, encodeFunctionData, size, sliceHex, type Address, type Hex, type PublicClient } from "viem";
import { frogVaultAbi } from "@/abi";
import { encodeMulticall, encodeSetAdapter, type VaultCall } from "@/lib/vaultCalls";
import { decodeSettingsSuffix, encodeSettingsSuffix, SettingsCodecError } from "./suffix";

export type SettingsTransaction = ReturnType<typeof buildSettingsTransaction>;

export function buildSettingsTransaction(vault: Address, calls: readonly VaultCall[], settings: unknown) {
  const { canonicalJson, settingsHash, dataSuffix } = encodeSettingsSuffix(settings);
  const inner = calls.map(({ data }) => data);
  return {
    vault, calls: [...calls], inner, canonicalJson, settingsHash, dataSuffix,
    data: concatHex([encodeMulticall(inner), dataSuffix]),
  };
}

/** Reaffirm an already enabled adapter so the indexer can bind the update to a real owner-only event. */
export function buildSettingsOnlyTransaction(vault: Address, enabledAdapter: Address, settings: unknown): SettingsTransaction {
  return buildSettingsTransaction(vault, [{ functionName: "setAdapter", data: encodeSetAdapter(enabledAdapter, true) }], settings);
}

/** Decode only the bytes after a canonical FrogVault ABI call. Authority is verified separately using the receipt. */
export function decodeSettingsCalldata(data: Hex) {
  let call: ReturnType<typeof decodeFunctionData<typeof frogVaultAbi>>;
  let prefix: Hex;
  try {
    call = decodeFunctionData({ abi: frogVaultAbi, data });
    prefix = encodeFunctionData({ abi: frogVaultAbi, ...call });
    if (!data.toLowerCase().startsWith(prefix.toLowerCase())) throw new Error("Noncanonical ABI prefix");
  } catch {
    throw new SettingsCodecError("calldata-malformed", "The vault calldata is not canonical ABI");
  }
  if (data.length === prefix.length) throw new SettingsCodecError("suffix-missing", "The transaction has no Farmhand settings suffix");
  return { ...decodeSettingsSuffix(sliceHex(data, size(prefix))), call, callLength: size(prefix) };
}

export function decodeSettingsTransaction(data: Hex) {
  const { call, ...settings } = decodeSettingsCalldata(data);
  if (call.functionName !== "multicall") throw new Error("Hiring requires a vault multicall.");
  const [inner] = call.args;
  const ownerEvent = inner.some((entry) => {
    try {
      return ["setAdapter", "grant"].includes(decodeFunctionData({ abi: frogVaultAbi, data: entry }).functionName);
    } catch {
      return false;
    }
  });
  if (!ownerEvent) throw new Error("This multicall does not prove a vault owner authorized the settings.");
  return { ...settings, inner };
}

export async function simulateSettingsTransaction(
  client: Pick<PublicClient, "call">, owner: Address, transaction: SettingsTransaction,
): Promise<void> {
  await client.call({ account: owner, to: transaction.vault, data: transaction.data });
}
