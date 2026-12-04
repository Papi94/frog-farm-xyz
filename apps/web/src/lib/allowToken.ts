import { decodeFunctionData, zeroAddress, type Address, type Hex } from "viem";
import { frogVaultAbi } from "@/abi";
import { DEFAULT_SPREAD_BPS, type ChainConfig, type TokenInfo } from "@/config/chains";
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

export interface PriceCheckOffAllowTokenPlan {
  token: TokenInfo;
  setting: TokenSettingInput;
  data: Hex;
}

/**
 * Builds a single-token `FrogVault.setTokens([setting])` owner call that allows the token with the vault's price
 * check off: the owner's explicit choice for a token without a usable Chainlink feed, or one they do not want
 * checked. The vault then sets no oracle floor and requires a non-zero operator minimum; Farmhands bound each trade by
 * a fresh venue quote less the owner's slippage limit. The chain's feed stays configured when it has one, so the token
 * is still priced for valuation and the check can be turned back on with the same feed.
 */
export function buildAllowTokenPriceCheckOffCall(config: ChainConfig, tokenAddress: Address): PriceCheckOffAllowTokenPlan | undefined {
  const match = config.tokens.find((entry) => entry.address.toLowerCase() === tokenAddress.toLowerCase());
  if (!match) return undefined;
  const setting: TokenSettingInput = {
    token: match.address,
    config: {
      allowed: true, oracleCheckDisabled: true, feed: match.feed?.address ?? zeroAddress,
      maxSpreadBps: match.feed ? DEFAULT_SPREAD_BPS : 0, maxStaleness: match.feed ? match.feed.heartbeatSeconds + 3_600 : 0,
    },
  };
  const errors = validateTokenSetting(setting);
  if (errors.length > 0) throw new Error(errors[0]);
  return { token: match, setting, data: encodeSetTokens([setting]) };
}

/**
 * Decodes `FrogVault.setTokens` calldata and verifies every field matches the reviewed token setting.
 * Used to display exact signed fields in the review dialog and gate signing on an exact match. The price check may be
 * on or off; it must equal the reviewed setting.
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
      config.feed.toLowerCase() === expected.config.feed.toLowerCase() &&
      config.maxSpreadBps === expected.config.maxSpreadBps &&
      config.maxStaleness === expected.config.maxStaleness;
    return { token: entry.token, config, matchesReview };
  } catch {
    return undefined;
  }
}
