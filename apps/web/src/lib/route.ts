import {
  decodeAbiParameters,
  encodeAbiParameters,
  encodePacked,
  getAddress,
  hexToNumber,
  isAddress,
  keccak256,
  size,
  sliceHex,
  type Address,
  type Hex,
} from "viem";

/**
 * Uniswap v3 packed path routes, as UniswapV3Adapter expects them: tokenIn | fee (uint24) | token | ... | tokenOut.
 * The vault only forwards routes whose keccak256 hash the owner granted, so the encoding must match
 * `abi.encodePacked` byte for byte.
 */

const ADDR_SIZE = 20;
const FEE_SIZE = 3;
const HOP_SIZE = FEE_SIZE + ADDR_SIZE;
const MAX_UINT24 = 0xff_ffff;

/** Fee tiers with deployed Uniswap v3 pools. Other uint24 values are encodable but almost never valid. */
export const V3_FEE_TIERS = [100, 500, 3000, 10_000] as const;

export interface V3Path {
  tokens: Address[];
  fees: number[];
}

export class RouteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RouteError";
  }
}

/** Encodes a v3 path. `fees[i]` is the pool fee between `tokens[i]` and `tokens[i + 1]`. */
export function encodeV3Path(tokens: readonly string[], fees: readonly number[]): Hex {
  if (tokens.length < 2) throw new RouteError("A route needs at least two tokens.");
  if (fees.length !== tokens.length - 1) throw new RouteError("A route needs exactly one fee per hop.");
  const checked = tokens.map((t, i) => {
    if (!isAddress(t, { strict: false })) throw new RouteError(`Route token ${i} is not an address.`);
    return getAddress(t);
  });
  for (let i = 0; i < fees.length; i++) {
    const fee = fees[i];
    if (!Number.isInteger(fee) || fee < 0 || fee > MAX_UINT24) {
      throw new RouteError(`Route fee ${i} must be an integer uint24.`);
    }
    if (checked[i].toLowerCase() === checked[i + 1].toLowerCase()) {
      throw new RouteError(`Route hop ${i} swaps a token for itself.`);
    }
  }

  const types: ("address" | "uint24")[] = [];
  const values: (Address | number)[] = [];
  checked.forEach((token, i) => {
    types.push("address");
    values.push(token);
    if (i < fees.length) {
      types.push("uint24");
      values.push(fees[i]);
    }
  });
  return encodePacked(types, values);
}

/** Single-hop path tokenIn | fee | tokenOut. */
export function encodeSingleHop(tokenIn: string, fee: number, tokenOut: string): Hex {
  return encodeV3Path([tokenIn, tokenOut], [fee]);
}

/** Decodes a packed v3 path, applying the same length rules as UniswapV3Adapter. */
export function decodeV3Path(path: Hex): V3Path {
  const length = size(path);
  if (length < ADDR_SIZE + HOP_SIZE || (length - ADDR_SIZE) % HOP_SIZE !== 0) {
    throw new RouteError("Invalid v3 path length.");
  }
  const tokens: Address[] = [getAddress(sliceHex(path, 0, ADDR_SIZE))];
  const fees: number[] = [];
  for (let offset = ADDR_SIZE; offset < length; offset += HOP_SIZE) {
    fees.push(hexToNumber(sliceHex(path, offset, offset + FEE_SIZE)));
    tokens.push(getAddress(sliceHex(path, offset + FEE_SIZE, offset + HOP_SIZE)));
  }
  return { tokens, fees };
}

/** The hash the vault checks in `isRouteAllowed`: keccak256 of the exact route bytes. */
export function routeHash(path: Hex): Hex {
  return keccak256(path);
}

/** Human-readable path such as `USDC | 3000 | NVDAc`. */
export function formatV3Path(path: Hex, label: (token: Address) => string = (t) => t): string {
  const { tokens, fees } = decodeV3Path(path);
  const parts: string[] = [];
  tokens.forEach((token, i) => {
    parts.push(label(token));
    if (i < fees.length) parts.push(String(fees[i]));
  });
  return parts.join(" | ");
}

// ---------------------------------------------------------------------------------------------------------------------
// Uniswap v4 PoolKey routes (UniswapV4Adapter) and token-pair routes (OracleSwapAdapter, Hedera testnet demo)
// ---------------------------------------------------------------------------------------------------------------------

/** How an adapter expects its `route` bytes. The vault only checks keccak256(route) against the grant. */
export type RouteEncoding = "uniswap-v3-path" | "uniswap-v4-poolkey" | "token-pair";

/** Uniswap v4 PoolKey. `fee` equal to the dynamic-fee flag means the hook sets the LP fee per swap. */
export interface V4PoolKey {
  currency0: Address;
  currency1: Address;
  fee: number;
  tickSpacing: number;
  hooks: Address;
}

/** LPFeeLibrary.DYNAMIC_FEE_FLAG: the pool's hook can change the LP fee for every swap. */
export const V4_DYNAMIC_FEE_FLAG = 0x80_0000;
const V4_ROUTE_SIZE = 5 * 32;
const PAIR_ROUTE_SIZE = 2 * ADDR_SIZE;
const ZERO = "0x0000000000000000000000000000000000000000";
const MAX_INT24 = 0x7f_ffff;
const v4KeyAbi = [
  { type: "address" },
  { type: "address" },
  { type: "uint24" },
  { type: "int24" },
  { type: "address" },
] as const;

function checked(value: string, name: string): Address {
  if (!isAddress(value, { strict: false })) throw new RouteError(`${name} is not an address.`);
  return getAddress(value);
}

/** `abi.encode(PoolKey)`, exactly the 160 bytes UniswapV4Adapter decodes. Its keccak256 is the v4 PoolId. */
export function encodeV4PoolKey(key: V4PoolKey): Hex {
  const c0 = checked(key.currency0, "currency0");
  const c1 = checked(key.currency1, "currency1");
  if (c0.toLowerCase() === ZERO || c1.toLowerCase() === ZERO) {
    throw new RouteError("UniswapV4Adapter rejects native currency (address zero).");
  }
  if (BigInt(c0) >= BigInt(c1)) throw new RouteError("PoolKey currencies must be sorted: currency0 < currency1.");
  if (!Number.isInteger(key.fee) || key.fee < 0 || key.fee > MAX_UINT24) throw new RouteError("PoolKey fee must be a uint24.");
  if (!Number.isInteger(key.tickSpacing) || key.tickSpacing < 1 || key.tickSpacing > MAX_INT24) {
    throw new RouteError("PoolKey tickSpacing must be a positive int24.");
  }
  return encodeAbiParameters(v4KeyAbi, [c0, c1, key.fee, key.tickSpacing, checked(key.hooks, "hooks")]);
}

/** Decodes a v4 route, applying UniswapV4Adapter's length rule. */
export function decodeV4PoolKey(route: Hex): V4PoolKey {
  if (size(route) !== V4_ROUTE_SIZE) throw new RouteError("A v4 route is exactly 160 bytes (abi.encode(PoolKey)).");
  const [currency0, currency1, fee, tickSpacing, hooks] = decodeAbiParameters(v4KeyAbi, route);
  return { currency0, currency1, fee, tickSpacing, hooks };
}

/** True when the pool's LP fee is set by its hook. Only the vault's oracle floor then protects output. */
export function isDynamicFee(key: Pick<V4PoolKey, "fee">): boolean {
  return key.fee === V4_DYNAMIC_FEE_FLAG;
}

/** True for hooked pools: the hook can change price and fees, so only the oracle floor protects output. */
export function hasHooks(key: Pick<V4PoolKey, "hooks">): boolean {
  return key.hooks.toLowerCase() !== ZERO;
}

/** OracleSwapAdapter route: exactly `abi.encodePacked(tokenIn, tokenOut)`. Direction matters. */
export function encodeTokenPair(tokenIn: string, tokenOut: string): Hex {
  const a = checked(tokenIn, "tokenIn");
  const b = checked(tokenOut, "tokenOut");
  if (a.toLowerCase() === b.toLowerCase()) throw new RouteError("A pair route swaps a token for itself.");
  return encodePacked(["address", "address"], [a, b]);
}

/** Infers the encoding from the length. v3 paths are 20 + 23k bytes, so 40 and 160 never collide with them. */
export function inferRouteEncoding(route: Hex): RouteEncoding {
  const length = size(route);
  if (length === V4_ROUTE_SIZE) return "uniswap-v4-poolkey";
  if (length === PAIR_ROUTE_SIZE) return "token-pair";
  return "uniswap-v3-path";
}

/** Human-readable route such as `v3 path USDC | 3000 | NVDAc`. */
export function formatRoute(
  route: Hex,
  label: (token: Address) => string = (t) => t,
  encoding: RouteEncoding = inferRouteEncoding(route),
): string {
  if (encoding === "uniswap-v3-path") return `v3 path ${formatV3Path(route, label)}`;
  if (encoding === "token-pair") {
    if (size(route) !== PAIR_ROUTE_SIZE) throw new RouteError("A pair route is exactly 40 bytes.");
    return `pair ${label(getAddress(sliceHex(route, 0, ADDR_SIZE)))} -> ${label(getAddress(sliceHex(route, ADDR_SIZE)))}`;
  }
  const key = decodeV4PoolKey(route);
  const fee = isDynamicFee(key) ? "dynamic (hook-set)" : String(key.fee);
  return `v4 PoolKey ${label(key.currency0)}/${label(key.currency1)}, fee ${fee}, tickSpacing ${key.tickSpacing}, hooks ${key.hooks}`;
}
