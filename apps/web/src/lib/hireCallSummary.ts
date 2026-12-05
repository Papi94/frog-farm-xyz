import { decodeFunctionData, type Hex } from "viem";
import { frogVaultAbi } from "@/abi";

/**
 * One plain sentence that says what the hire multicall does, decoded from the exact inner calls that are signed.
 * Anything that is not a known owner setup call makes the summary say so instead of guessing.
 */
export function describeHireCalls(calls: readonly { data: Hex }[]): string {
  const parts: string[] = [];
  let unknown = 0;
  for (const call of calls) {
    let decoded: ReturnType<typeof decodeFunctionData<typeof frogVaultAbi>>;
    try {
      decoded = decodeFunctionData({ abi: frogVaultAbi, data: call.data });
    } catch {
      unknown += 1;
      continue;
    }
    switch (decoded.functionName) {
      case "revoke": {
        const ids = decoded.args[0] as readonly bigint[];
        parts.push(`stop ${ids.length} old ${ids.length === 1 ? "permission" : "permissions"}`);
        break;
      }
      case "setAdapter": {
        const enabled = decoded.args[1] as boolean;
        parts.push(enabled ? "enable the swap adapter" : "disable the swap adapter");
        break;
      }
      case "setTokens": {
        const tokens = decoded.args[0] as readonly unknown[];
        parts.push(`set ${tokens.length} ${tokens.length === 1 ? "token" : "tokens"} and their price checks`);
        break;
      }
      case "grant": {
        const grants = decoded.args[0] as readonly unknown[];
        parts.push(`create ${grants.length} ${grants.length === 1 ? "permission" : "permissions"} with caps, budget, rate limit and end date`);
        break;
      }
      default:
        unknown += 1;
    }
  }
  if (unknown > 0 || parts.length === 0) {
    return "One call to your own vault. Some steps could not be read here, so check the calldata below before you sign.";
  }
  const list = parts.length === 1 ? parts[0] : `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
  return `One call to your own vault: ${list}. It also records the Farmhand settings. No token approval. No ownership change. No value sent.`;
}
