import { encodePacked, getAddress, isAddress, keccak256, size, sliceHex, hexToNumber, type Address, type Hex } from "viem";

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
