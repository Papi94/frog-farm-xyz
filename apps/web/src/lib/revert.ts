import { BaseError, decodeErrorResult, isHex, RawContractError, type Hex } from "viem";
import { frogVaultAbi } from "@/abi";
import { errorMessage } from "./errors";

function hexData(value: unknown): Hex | undefined {
  if (typeof value === "string" && isHex(value)) return value;
  if (value && typeof value === "object" && "data" in value) {
    const inner = (value as { data?: unknown }).data;
    if (typeof inner === "string" && isHex(inner)) return inner;
  }
  return undefined;
}

/** Extracts raw revert data from a viem call or simulation error (RawContractError or an RPC error's `data`). */
export function revertData(error: unknown): Hex | undefined {
  if (!(error instanceof BaseError)) return undefined;
  const raw = error.walk((e) => e instanceof RawContractError) as RawContractError | null;
  const fromRaw = hexData(raw?.data);
  if (fromRaw) return fromRaw;
  const withData = error.walk((e) => hexData((e as { data?: unknown }).data) !== undefined) as { data?: unknown } | null;
  return hexData(withData?.data);
}

/** Names a FrogVault custom error (including PriceFloor errors), Error(string), or Panic; otherwise the message. */
export function describeRevert(error: unknown): string {
  const data = revertData(error);
  if (data && data !== "0x") {
    try {
      const decoded = decodeErrorResult({ abi: frogVaultAbi, data });
      const args = (decoded.args ?? []).map((a) => String(a)).join(", ");
      return `${decoded.errorName}(${args})`;
    } catch {
      return `reverted with unknown data ${data}`;
    }
  }
  return errorMessage(error);
}
