import { encodeFunctionData, getAddress, type Address, type Hex, type PublicClient } from "viem";
import { frogVaultAbi, guardedUniswapV3AdapterAbi } from "@/abi";

/**
 * Typed reads and writes for GuardedUniswapV3Adapter's per-vault pool protections
 * (contracts/src/adapters/GuardedUniswapV3Adapter.sol). Settings live in the adapter, keyed by vault, and only the
 * vault's owner can change them: directly with `setGuardConfigTx`, or inside a vault `multicall` with
 * `setGuardConfigVaultCall` (the vault calls the adapter through `ownerExecute`). A vault that never set anything
 * uses the defaults below; no check is off by default.
 */

/** Mirrors GuardedUniswapV3Adapter.GuardConfig. */
export interface GuardConfig {
  /** Explicit opt-out of the per-pool spot price vs TWAP check. The TWAP slippage floor still applies. */
  twapCheckDisabled: boolean;
  /** Explicit opt-out of the spot price vs Chainlink check. Also skipped when the vault turns a token's oracle off. */
  oracleCheckDisabled: boolean;
  maxSpotTwapDeviationBps: number;
  maxSpotOracleDeviationBps: number;
  /** Largest shortfall below the route's TWAP output after pool fees. Always enforced. */
  maxSlippageBps: number;
  /** TWAP length in seconds. */
  twapWindow: number;
}

export interface GuardSettings {
  config: GuardConfig;
  /** True when the vault has not set its own settings and the adapter's defaults apply. */
  isDefault: boolean;
}

export interface TwapQuote {
  /** Output at each pool's TWAP after pool fees. */
  twapAmountOut: bigint;
  /** The minimum output the adapter enforces: twapAmountOut less the vault's maximum slippage, rounded up. */
  minAmountOut: bigint;
}

/** The adapter's defaults (DEFAULT_* constants). */
export const DEFAULT_GUARD_CONFIG: Readonly<GuardConfig> = Object.freeze({
  twapCheckDisabled: false,
  oracleCheckDisabled: false,
  maxSpotTwapDeviationBps: 200,
  maxSpotOracleDeviationBps: 300,
  maxSlippageBps: 50,
  twapWindow: 300,
});

type NumericField = "maxSpotTwapDeviationBps" | "maxSpotOracleDeviationBps" | "maxSlippageBps" | "twapWindow";

/** The adapter's hard bounds, inclusive. `setGuardConfig` reverts with InvalidGuardConfig outside them. */
export const GUARD_BOUNDS: Readonly<Record<NumericField, { min: number; max: number }>> = Object.freeze({
  maxSpotTwapDeviationBps: { min: 10, max: 1_000 },
  maxSpotOracleDeviationBps: { min: 10, max: 2_000 },
  maxSlippageBps: { min: 1, max: 500 },
  twapWindow: { min: 120, max: 3_600 },
});

/**
 * Field errors for values the adapter would reject. Every value is checked, even for a check that is opted out of. On
 * a production-profile adapter (`oracleRequired`), the Chainlink opt-out is rejected too.
 */
export function validateGuardConfig(
  config: GuardConfig,
  profile: { oracleRequired?: boolean } = {},
): Partial<Record<NumericField | "oracleCheckDisabled", string>> {
  const errors: Partial<Record<NumericField | "oracleCheckDisabled", string>> = {};
  if (profile.oracleRequired && config.oracleCheckDisabled) {
    errors.oracleCheckDisabled = "this adapter requires the Chainlink check";
  }
  for (const field of Object.keys(GUARD_BOUNDS) as NumericField[]) {
    const { min, max } = GUARD_BOUNDS[field];
    const value = config[field];
    if (!Number.isInteger(value) || value < min || value > max) {
      errors[field] = `must be a whole number from ${min} to ${max}`;
    }
  }
  return errors;
}

/**
 * The adapter's profile, from `readGuardProfile`. Write helpers require it so a client never sends a setting the
 * adapter would refuse.
 */
export interface GuardProfile {
  oracleRequired: boolean;
}

function args(config: GuardConfig, profile: GuardProfile) {
  const errors = validateGuardConfig(config, profile);
  const first = Object.entries(errors)[0];
  if (first) throw new Error(`Invalid pool protection ${first[0]}: ${first[1]}`);
  return {
    twapCheckDisabled: config.twapCheckDisabled,
    oracleCheckDisabled: config.oracleCheckDisabled,
    maxSpotTwapDeviationBps: config.maxSpotTwapDeviationBps,
    maxSpotOracleDeviationBps: config.maxSpotOracleDeviationBps,
    maxSlippageBps: config.maxSlippageBps,
    twapWindow: config.twapWindow,
  };
}

/**
 * Reads the adapter's profile. With `oracleRequired` (the production profile) the Chainlink check cannot be turned
 * off, and swaps revert while the vault has the oracle check off for either token.
 */
export async function readGuardProfile(
  client: Pick<PublicClient, "readContract">,
  adapter: Address,
  blockNumber?: bigint,
): Promise<GuardProfile> {
  const oracleRequired = await client.readContract({
    address: adapter,
    abi: guardedUniswapV3AdapterAbi,
    functionName: "oracleRequired",
    blockNumber,
  });
  return { oracleRequired };
}

/** Reads the settings that apply to `vault`'s swaps. */
export async function readGuardSettings(
  client: Pick<PublicClient, "readContract">,
  adapter: Address,
  vault: Address,
  blockNumber?: bigint,
): Promise<GuardSettings> {
  const [config, isDefault] = await client.readContract({
    address: adapter,
    abi: guardedUniswapV3AdapterAbi,
    functionName: "guardSettings",
    args: [vault],
    blockNumber,
  });
  return { config: { ...config }, isDefault };
}

/**
 * Reads the TWAP output and the enforced minimum for `amountIn` along a packed v3 path under `vault`'s settings. It
 * runs no deviation checks and reverts with ObservationTooShort or PoolNotFound like a swap would.
 */
export async function readTwapQuote(
  client: Pick<PublicClient, "readContract">,
  adapter: Address,
  vault: Address,
  route: Hex,
  amountIn: bigint,
  blockNumber?: bigint,
): Promise<TwapQuote> {
  const [twapAmountOut, minAmountOut] = await client.readContract({
    address: adapter,
    abi: guardedUniswapV3AdapterAbi,
    functionName: "twapQuote",
    args: [vault, route, amountIn],
    blockNumber,
  });
  return { twapAmountOut, minAmountOut };
}

/** A transaction the vault owner sends to the adapter directly. */
export interface GuardTx {
  to: Address;
  data: Hex;
}

/**
 * The owner's direct `setGuardConfig` transaction. Throws on a value outside the adapter's bounds, and on a Chainlink
 * opt-out when the adapter's profile (read with `readGuardProfile`) requires the oracle.
 */
export function setGuardConfigTx(adapter: Address, vault: Address, config: GuardConfig, profile: GuardProfile): GuardTx {
  return {
    to: getAddress(adapter),
    data: encodeFunctionData({
      abi: guardedUniswapV3AdapterAbi,
      functionName: "setGuardConfig",
      args: [vault, args(config, profile)],
    }),
  };
}

/** The owner's direct `resetGuardConfig` transaction, returning the vault to the defaults. */
export function resetGuardConfigTx(adapter: Address, vault: Address): GuardTx {
  return {
    to: getAddress(adapter),
    data: encodeFunctionData({ abi: guardedUniswapV3AdapterAbi, functionName: "resetGuardConfig", args: [vault] }),
  };
}

/**
 * Vault calldata, `ownerExecute([adapter.setGuardConfig(vault, config)])`, for one element of the owner's vault
 * `multicall`, so enabling the adapter, setting its protections, and granting can be one signature.
 */
export function setGuardConfigVaultCall(
  adapter: Address,
  vault: Address,
  config: GuardConfig,
  profile: GuardProfile,
): Hex {
  const inner = setGuardConfigTx(adapter, vault, config, profile);
  return encodeFunctionData({
    abi: frogVaultAbi,
    functionName: "ownerExecute",
    args: [[{ target: inner.to, value: 0n, data: inner.data }]],
  });
}
