import {
  decodeFunctionData,
  encodeFunctionData,
  formatEther,
  getAddress,
  isAddress,
  isHex,
  maxUint256,
  parseAbi,
  size,
  sliceHex,
  zeroAddress,
  type Address,
  type Hex,
} from "viem";
import { erc20Abi, frogVaultAbi } from "@/abi";

const recognizedErc20Abi = [
  ...erc20Abi,
  ...parseAbi([
    "function allowance(address owner, address spender) view returns (uint256)",
    "function name() view returns (string)",
    "function totalSupply() view returns (uint256)",
  ]),
] as const;

const erc20ReadArguments = {
  balanceOf: ["account"],
  allowance: ["owner", "spender"],
  decimals: [],
  symbol: [],
  name: [],
  totalSupply: [],
} as const;

export interface OwnerCallRow {
  target: string;
  /** Native value in wei, as a decimal integer string. */
  value: string;
  data: string;
}

export interface OwnerCall {
  target: Address;
  value: bigint;
  data: Hex;
}

export interface ParsedOwnerCalls {
  calls: OwnerCall[];
  errors: string[];
  fieldErrors: Partial<Record<keyof OwnerCallRow, string>>[];
}

/** Parses raw owner-call rows. Nothing is inferred: target, wei value, and calldata are taken exactly as typed. */
export function parseOwnerCalls(rows: readonly OwnerCallRow[]): ParsedOwnerCalls {
  const calls: OwnerCall[] = [];
  const errors: string[] = [];
  const fieldErrors: ParsedOwnerCalls["fieldErrors"] = [];
  if (rows.length === 0) errors.push("Add at least one call.");
  rows.forEach((row, i) => {
    const target = row.target.trim();
    const value = row.value.trim() || "0";
    const data = row.data.trim() || "0x";
    const rowErrors: ParsedOwnerCalls["fieldErrors"][number] = {};
    if (!isAddress(target, { strict: false }) || target.toLowerCase() === zeroAddress) {
      rowErrors.target = "target must be a non-zero address.";
    }
    if (!/^\d+$/.test(value) || BigInt(value) > maxUint256) {
      rowErrors.value = "value must be a whole number of wei.";
    }
    if (!isHex(data, { strict: true }) || (data.length - 2) % 2 !== 0) {
      rowErrors.data = "calldata must be 0x-prefixed hex bytes.";
    } else if (data !== "0x" && size(data as Hex) < 4) {
      rowErrors.data = "calldata shorter than a 4-byte selector.";
    }
    fieldErrors.push(rowErrors);
    const messages = Object.values(rowErrors);
    if (messages.length === 0) calls.push({ target: getAddress(target), value: BigInt(value), data: data as Hex });
    else errors.push(...messages.map((message) => `Call ${i + 1}: ${message}`));
  });
  return { calls, errors, fieldErrors };
}

export function encodeOwnerExecute(calls: readonly OwnerCall[]): Hex {
  return encodeFunctionData({ abi: frogVaultAbi, functionName: "ownerExecute", args: [calls.map((c) => ({ ...c }))] });
}

export function totalValue(calls: readonly OwnerCall[]): bigint {
  return calls.reduce((sum, c) => sum + c.value, 0n);
}

export interface OwnerCallAnalysis {
  selector: Hex | null;
  decoded: string | null;
  /** The selector matches a standard ERC-20 read. The target's implementation still needs review. */
  readOnly?: true;
  warnings: string[];
}

/** Best-effort decoding of well-known selectors plus risk flags. Raw data is always shown alongside. */
export function analyzeOwnerCall(call: OwnerCall, vault: Address): OwnerCallAnalysis {
  const warnings: string[] = [];
  const same = (a: string) => a.toLowerCase() === vault.toLowerCase();
  if (call.value > 0n) warnings.push(`Sends ${formatEther(call.value)} native tokens from the vault.`);
  if (call.data === "0x") {
    if (call.value === 0n) warnings.push("No calldata and no value: this call does nothing.");
    return { selector: null, decoded: call.value > 0n ? "native transfer" : null, warnings };
  }
  if (same(call.target)) warnings.push("Targets the vault itself.");

  const selector = sliceHex(call.data, 0, 4);
  try {
    const { functionName, args } = decodeFunctionData({ abi: recognizedErc20Abi, data: call.data });
    if (functionName === "transfer") {
      const [to, amount] = args as readonly [Address, bigint];
      if (!same(to)) warnings.push(`Transfers tokens out of the vault to ${to}.`);
      return { selector, decoded: `ERC-20 transfer(to=${to}, amount=${amount})`, warnings };
    }
    if (functionName === "approve") {
      const [spender, amount] = args as readonly [Address, bigint];
      if (amount === maxUint256) warnings.push("Unlimited approval.");
      if (!same(spender) && amount > 0n) warnings.push(`Lets ${spender} spend the vault's tokens.`);
      return { selector, decoded: `ERC-20 approve(spender=${spender}, amount=${amount})`, warnings };
    }
    if (functionName === "transferFrom") {
      const [from, to, amount] = args as readonly [Address, Address, bigint];
      if (!same(to)) warnings.push(`Moves tokens to ${to}, not the vault.`);
      return { selector, decoded: `ERC-20 transferFrom(from=${from}, to=${to}, amount=${amount})`, warnings };
    }
    const canonical = encodeFunctionData({ abi: recognizedErc20Abi, functionName, args });
    if (canonical.toLowerCase() === call.data.toLowerCase()) {
      const argumentNames = erc20ReadArguments[functionName];
      const parameters = argumentNames.map((name, index) => `${name}=${args?.[index]}`).join(", ");
      return { selector, decoded: `ERC-20 ${functionName}(${parameters}) (read-only selector)`, readOnly: true, warnings };
    }
  } catch {
    // Not a known ERC-20 call.
  }
  warnings.push("Unknown selector: review the raw calldata and the target contract before signing.");
  return { selector, decoded: null, warnings };
}
