import { decodeFunctionData, type Address, type Hex } from "viem";
import { frogVaultAbi } from "@/abi";
import type { ChainConfig } from "@/config/chains";
import type { HireToken } from "@/config/hireRegistry";
import { defaultTokenSetting } from "@/farmhands/settings/basket";
import { encodeSetTokens, validateTokenSetting, type TokenConfigInput, type TokenSettingInput } from "./vaultCalls";

export interface AllowTokenPlan {
  token: HireToken;
  setting: TokenSettingInput;
  data: Hex;
}

export interface DecodedAllowTokenCall {
  token: Address;
  config: TokenConfigInput;
  /** True only when the exact signed setTokens calldata matches the reviewed TokenSettingInput. */
  matchesReview: boolean;
}

/**
 * Builds a single-token `FrogVault.setTokens([setting])` owner call using the chain's
 * default oracle-checked token config (feed, default 100 bps spread, heartbeat + 1h staleness).
 * Returns undefined for tokens without a checked-in Chainlink feed on this chain.
 */
export function buildAllowTokenCall(config: ChainConfig, tokenAddress: Address): AllowTokenPlan | undefined {
  const match = config.tokens.find(
    (entry): entry is HireToken =>
      entry.address.toLowerCase() === tokenAddress.toLowerCase() && entry.feed !== undefined,
  );
  if (!match) return undefined;

  const setting = defaultTokenSetting(match);
  const errors = validateTokenSetting(setting);
  if (errors.length > 0) {
    throw new Error(errors[0]);
  }
  const data = encodeSetTokens([setting]);
  return { token: match, setting, data };
}

/**
 * Decodes `FrogVault.setTokens` calldata and verifies every field matches the reviewed token setting.
 * Used to display exact signed fields in the review dialog and gate signing on an exact match.
 */
export function decodeAllowTokenCall(data: Hex, expected: TokenSettingInput): DecodedAllowTokenCall | undefined {
  try {
    const decoded = decodeFunctionData({ abi: frogVaultAbi, data });
    if (decoded.functionName !== "setTokens") return undefined;
    const [entries] = decoded.args;
    if (entries.length !== 1) return undefined;
    const [entry] = entries;
    const config: TokenConfigInput = {
      allowed: entry.config.allowed,
      oracleCheckDisabled: entry.config.oracleCheckDisabled,
      feed: entry.config.feed,
      maxSpreadBps: Number(entry.config.maxSpreadBps),
      maxStaleness: Number(entry.config.maxStaleness),
    };
    const matchesReview =
      entry.token.toLowerCase() === expected.token.toLowerCase() &&
      config.allowed === expected.config.allowed &&
      config.allowed === true &&
      config.oracleCheckDisabled === expected.config.oracleCheckDisabled &&
      config.oracleCheckDisabled === false &&
      config.feed.toLowerCase() === expected.config.feed.toLowerCase() &&
      config.maxSpreadBps === expected.config.maxSpreadBps &&
      config.maxStaleness === expected.config.maxStaleness;
    return { token: entry.token, config, matchesReview };
  } catch {
    return undefined;
  }
}
