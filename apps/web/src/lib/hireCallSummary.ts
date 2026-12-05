import { decodeFunctionData, type Address, type Hex } from "viem";
import { frogVaultAbi } from "@/abi";
import { decodeSettingsCalldata } from "@/farmhands/settings/transaction";

/** The wallet request the hire flow sends: the target, the native value (absent means none) and the full calldata. */
export interface HireTransactionRequest {
  to: Address;
  value?: bigint;
  data: Hex;
}

export const HIRE_SUMMARY_FALLBACK =
  "This transaction could not be summarised here. Check the calldata below before you sign.";

const sameAddress = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * One plain sentence that says what the hire transaction does. Each claim is checked against the exact request:
 * - "One call to your own vault": the request targets `vault`, and the calldata is a vault multicall whose inner
 *   calls are the vault's own owner calls. OpenZeppelin Multicall delegatecalls the vault itself for each entry.
 * - "No value sent": the request carries zero native value.
 * - "It also records the Farmhand settings": the calldata ends with a valid settings suffix whose hash is the
 *   signed settings hash.
 * Anything else returns the fallback sentence instead of guessing.
 */
export function describeHireTransaction(
  request: HireTransactionRequest,
  expected: { vault: Address; settingsHash: Hex },
): string {
  if (!sameAddress(request.to, expected.vault)) return HIRE_SUMMARY_FALLBACK;
  if ((request.value ?? 0n) !== 0n) return HIRE_SUMMARY_FALLBACK;

  let decoded: ReturnType<typeof decodeSettingsCalldata>;
  try {
    decoded = decodeSettingsCalldata(request.data);
  } catch {
    return HIRE_SUMMARY_FALLBACK;
  }
  if (decoded.settingsHash.toLowerCase() !== expected.settingsHash.toLowerCase()) return HIRE_SUMMARY_FALLBACK;
  if (decoded.call.functionName !== "multicall") return HIRE_SUMMARY_FALLBACK;

  const parts: string[] = [];
  for (const data of decoded.call.args[0]) {
    let inner: ReturnType<typeof decodeFunctionData<typeof frogVaultAbi>>;
    try {
      inner = decodeFunctionData({ abi: frogVaultAbi, data });
    } catch {
      return HIRE_SUMMARY_FALLBACK;
    }
    switch (inner.functionName) {
      case "revoke": {
        const ids = inner.args[0];
        parts.push(`stop ${ids.length} old ${ids.length === 1 ? "permission" : "permissions"}`);
        break;
      }
      case "setAdapter":
        parts.push(inner.args[1] ? "enable the swap adapter" : "disable the swap adapter");
        break;
      case "setTokens": {
        const tokens = inner.args[0];
        parts.push(`set ${tokens.length} ${tokens.length === 1 ? "token" : "tokens"} and their price checks`);
        break;
      }
      case "grant": {
        const grants = inner.args[0];
        parts.push(`create ${grants.length} ${grants.length === 1 ? "permission" : "permissions"} with caps, budget, rate limit and end date`);
        break;
      }
      default:
        return HIRE_SUMMARY_FALLBACK;
    }
  }
  if (parts.length === 0) return HIRE_SUMMARY_FALLBACK;
  const list = parts.length === 1 ? parts[0] : `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
  return `One call to your own vault: ${list}. It also records the Farmhand settings. No token approval. No ownership change. No value sent.`;
}
