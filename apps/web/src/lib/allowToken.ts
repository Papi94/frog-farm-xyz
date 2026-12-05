import { decodeFunctionData, zeroAddress, type Address, type Hex } from "viem";
import { frogVaultAbi } from "@/abi";
import { DEFAULT_SPREAD_BPS, defaultMaxFeedAge, type ChainConfig, type TokenInfo } from "@/config/chains";
import type { HireToken } from "@/config/hireRegistry";
import { defaultTokenSetting } from "@/farmhands/settings/basket";
import { encodeSetTokens, validateTokenSetting, type TokenConfigInput, type TokenSettingInput } from "./vaultCalls";

export interface AllowTokenPlan {
  token: HireToken;
  setting: TokenSettingInput;
  /** Tokens allowed in the same call because `token.allowWith` names them and they are not allowed yet. */
  companions: { token: HireToken; setting: TokenSettingInput }[];
  /** Every setting in the call, in order: `setting`, then each companion's. */
  settings: TokenSettingInput[];
  data: Hex;
}

export interface DecodedAllowTokenCall {
  token: Address;
  config: TokenConfigInput;
  /** Entries after the first, decoded in order. */
  companions: { token: Address; config: TokenConfigInput }[];
  /** True only when the exact signed setTokens calldata matches every reviewed TokenSettingInput, in order. */
  matchesReview: boolean;
}

function fedToken(config: ChainConfig, address: Address): HireToken | undefined {
  return config.tokens.find(
    (entry): entry is HireToken => entry.address.toLowerCase() === address.toLowerCase() && entry.feed !== undefined,
  );
}

function checkedSetting(token: HireToken): TokenSettingInput {
  const setting = defaultTokenSetting(token);
  const errors = validateTokenSetting(setting);
  if (errors.length > 0) throw new Error(errors[0]);
  return setting;
}

/**
 * Builds a `FrogVault.setTokens([...])` owner call using the chain's default oracle-checked token config (feed, default
 * 100 bps spread, heartbeat + 1h staleness). Tokens the chosen one names in `allowWith` are added, in order, unless
 * `isAllowed` says they are already allowed. Returns undefined for tokens without a checked-in Chainlink feed.
 */
export function buildAllowTokenCall(
  config: ChainConfig, tokenAddress: Address, isAllowed: (token: Address) => boolean = () => false,
): AllowTokenPlan | undefined {
  const match = fedToken(config, tokenAddress);
  if (!match) return undefined;
  const setting = checkedSetting(match);
  const companions = (match.allowWith ?? []).flatMap((address) => {
    const token = fedToken(config, address);
    return token && !isAllowed(token.address) ? [{ token, setting: checkedSetting(token) }] : [];
  });
  const settings = [setting, ...companions.map((companion) => companion.setting)];
  return { token: match, setting, companions, settings, data: encodeSetTokens(settings) };
}

export interface PriceCheckOffAllowTokenPlan {
  token: TokenInfo;
  setting: TokenSettingInput;
  companions: [];
  settings: TokenSettingInput[];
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
      allowed: true,
      oracleCheckDisabled: true,
      feed: match.feed?.address ?? zeroAddress,
      maxSpreadBps: DEFAULT_SPREAD_BPS,
      maxStaleness: defaultMaxFeedAge(match.feed),
    },
  };
  const errors = validateTokenSetting(setting);
  if (errors.length > 0) throw new Error(errors[0]);
  return { token: match, setting, companions: [], settings: [setting], data: encodeSetTokens([setting]) };
}

/**
 * Decodes `FrogVault.setTokens` calldata and verifies every field matches the reviewed token setting.
 * Used to display exact signed fields in the review dialog and gate signing on an exact match. The price check may be
 * on or off; it must equal the reviewed setting.
 */
export function decodeAllowTokenCall(
  data: Hex, expected: TokenSettingInput, expectedCompanions: readonly TokenSettingInput[] = [],
): DecodedAllowTokenCall | undefined {
  try {
    const decoded = decodeFunctionData({ abi: frogVaultAbi, data });
    if (decoded.functionName !== "setTokens") return undefined;
    const [entries] = decoded.args;
    const reviewed = [expected, ...expectedCompanions];
    if (entries.length !== reviewed.length) return undefined;
    const read = entries.map((entry) => ({
      token: entry.token,
      config: {
        allowed: entry.config.allowed,
        oracleCheckDisabled: entry.config.oracleCheckDisabled,
        feed: entry.config.feed,
        maxSpreadBps: Number(entry.config.maxSpreadBps),
        maxStaleness: Number(entry.config.maxStaleness),
      } as TokenConfigInput,
    }));
    const matchesReview = read.every(({ token, config }, index) => {
      const want = reviewed[index]!;
      return token.toLowerCase() === want.token.toLowerCase() &&
        config.allowed === want.config.allowed &&
        config.allowed === true &&
        config.oracleCheckDisabled === want.config.oracleCheckDisabled &&
        config.feed.toLowerCase() === want.config.feed.toLowerCase() &&
        config.maxSpreadBps === want.config.maxSpreadBps &&
        config.maxStaleness === want.config.maxStaleness;
    });
    const [first, ...companions] = read;
    return { token: first!.token, config: first!.config, companions, matchesReview };
  } catch {
    return undefined;
  }
}
