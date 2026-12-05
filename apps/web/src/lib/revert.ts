import {
  BaseError,
  decodeErrorResult,
  isHex,
  parseAbi,
  RawContractError,
  size,
  sliceHex,
  toFunctionSelector,
  toFunctionSignature,
  type Abi,
  type Hex,
} from "viem";
import {
  frogVaultAbi,
  guardedUniswapV3AdapterAbi,
  oracleSwapAdapterErrorsAbi,
  uniswapV3AdapterAbi,
  uniswapV4AdapterAbi,
} from "@/abi";
import { errorMessage } from "./errors";
import { formatUtc } from "./format";

const erc20ErrorsAbi = parseAbi([
  "error ERC20InsufficientBalance(address sender, uint256 balance, uint256 needed)",
  "error ERC20InsufficientAllowance(address spender, uint256 allowance, uint256 needed)",
  "error ERC20InvalidSender(address sender)",
  "error ERC20InvalidReceiver(address receiver)",
]);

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

/**
 * Every custom error the app can meet on an owner simulation or an operator execution: FrogVault (including the
 * PriceFloor library and OpenZeppelin errors it can raise) and the swap adapters, whose reverts bubble up through
 * `execute`. Errors with the same signature in several contracts share one selector, so all sources are kept.
 */
const ERROR_SOURCES: readonly { source: string; abi: readonly unknown[]; ownErrorsOnly?: boolean }[] = [
  { source: "FrogVault", abi: frogVaultAbi },
  { source: "UniswapV3Adapter", abi: uniswapV3AdapterAbi },
  // The guarded adapter re-raises the vault's PriceFloor and OpenZeppelin errors (StalePrice, ...). Those keep the
  // vault's attribution, so an ordinary vault revert never names the adapter; only its own errors list it.
  { source: "GuardedUniswapV3Adapter", abi: guardedUniswapV3AdapterAbi, ownErrorsOnly: true },
  { source: "UniswapV4Adapter", abi: uniswapV4AdapterAbi },
  { source: "OracleSwapAdapter", abi: oracleSwapAdapterErrorsAbi },
  // OpenZeppelin ERC-20 errors from the test tokens, such as a swap from a vault that holds too little input.
  { source: "ERC20", abi: erc20ErrorsAbi },
];

type AbiError = Extract<Abi[number], { type: "error" }>;

interface KnownError {
  item: AbiError;
  sources: string[];
}

const errorsBySelector: ReadonlyMap<Hex, KnownError> = (() => {
  const map = new Map<Hex, KnownError>();
  const vaultSelectors = new Set<Hex>();
  for (const { source, abi, ownErrorsOnly } of ERROR_SOURCES) {
    for (const item of abi as readonly { type: string }[]) {
      if (item.type !== "error") continue;
      const error = item as AbiError;
      // Error selectors are computed exactly like function selectors from the canonical signature.
      const selector = toFunctionSelector(toFunctionSignature({ ...error, type: "function", outputs: [], stateMutability: "nonpayable" }));
      if (source === "FrogVault") vaultSelectors.add(selector);
      if (ownErrorsOnly && vaultSelectors.has(selector)) continue;
      const entry = map.get(selector);
      if (!entry) map.set(selector, { item: error, sources: [source] });
      else if (!entry.sources.includes(source)) entry.sources.push(source);
    }
  }
  return map;
})();

export interface DecodedRevert {
  name: string;
  args: readonly unknown[];
  /** Contracts that declare this error. Empty for Error(string) and Panic(uint256). */
  sources: string[];
  /** Plain-language explanation for errors an owner or operator commonly meets. */
  hint?: string;
}

const HINTS: Record<string, (args: readonly unknown[]) => string | undefined> = {
  RateLimited: (a) => `rate limit reached; the window resets at ${formatUtc(a[0] as bigint)}`,
  GrantRevokedError: () => "the grant is revoked",
  GrantExpired: () => "the grant has expired",
  NotOperator: () => "only the grant's operator can execute it",
  AmountAboveTradeLimit: () => "the amount is above the grant's per-trade cap",
  BudgetExceeded: () => "the amount is above the grant's remaining budget",
  AdapterDisabled: () => "the owner has disabled this adapter",
  RouteNotAllowed: () => "the route hash is not in the grant",
  TokenNotAllowed: () => "the token is not whitelisted",
  InvalidGrant: () =>
    "grant parameters are invalid (zero caps, cap above budget, past expiry, no routes, or a zero rate limit)",
  InvalidTokenConfig: () => "an oracle-checked token needs a feed, a non-zero max age, and a spread within the cap",
  MinOutputRequired: () => "a token has no oracle check, so the operator must name a non-zero minimum output",
  InsufficientOutput: () => "the swap returned less than the enforced minimum output",
  StalePrice: () => "the Chainlink feed is older than the token's max feed age",
  InvalidPrice: () => "the Chainlink feed returned a non-positive price",
  SequencerDown: () => "the L2 sequencer is down",
  SequencerGracePeriod: () => "the L2 sequencer recently restarted and is in its grace period",
  InsufficientInventory: () => "the testnet adapter has too little inventory of the output token",
  InputShortfall: () => "the testnet adapter received less input than requested (fee-on-transfer token?)",
  OwnableUnauthorizedAccount: () => "only the vault owner can do this",
  ERC20InsufficientBalance: (a) => `the sender holds ${String(a[1])} base units of the token and needs ${String(a[2])}`,
  PoolSpotTwapDeviation: (a) =>
    `the pool price is ${bps(a[3])} away from its recent average, above your ${bps(a[4])} limit; it may be manipulated`,
  PoolOracleDeviation: (a) =>
    `the pool price is ${bps(a[2])} away from the Chainlink price, above your ${bps(a[3])} limit; it may be manipulated`,
  ObservationTooShort: (a) =>
    `the pool keeps too little price history for a ${String(a[2])}-second average; its observation cardinality must be raised`,
  PoolNotFound: () => "the route names a Uniswap pool that does not exist",
  // SwapRouter02's minimum check, which the guarded adapter raises to its TWAP slippage floor.
  Error: (a) =>
    a[0] === "Too little received"
      ? "the swap would return less than the enforced minimum: the vault's Chainlink floor or the pool guard's slippage limit"
      : undefined,
  NotVaultOwner: () => "only the vault owner can change its pool protections",
  InvalidGuardConfig: () => "a pool protection setting is outside its allowed range",
  OracleCheckRequired: () =>
    "this adapter requires the Chainlink check, and the vault has it turned off for a token in this trade",
  OracleOptOutNotAllowed: () => "this adapter's Chainlink check cannot be turned off",
  UnsupportedTokenDecimals: () => "a token's decimals are outside the range the pool check supports",
  UnsupportedFeedDecimals: () => "a Chainlink feed's decimals are outside the range the pool check supports",
  InputNotReceived: () => "the adapter received less input than sent (fee-on-transfer token?)",
  QuoteOverflow: () => "the pool price is too extreme to quote",
};

/** Formats a basis-point revert argument as a percentage, such as 512n as 5.12%. */
function bps(value: unknown): string {
  if (typeof value !== "bigint") return String(value);
  if (value > 1_000_000n) return "over 10000%";
  const whole = value / 100n;
  const frac = (value % 100n).toString().padStart(2, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}%` : `${whole}%`;
}

/** Decodes revert data against every known contract error, Error(string), and Panic(uint256). */
export function decodeRevert(data: Hex): DecodedRevert | undefined {
  if (size(data) < 4) return undefined;
  const known = errorsBySelector.get(sliceHex(data, 0, 4));
  try {
    const decoded = decodeErrorResult({ abi: known ? [known.item] : [], data });
    const args = decoded.args ?? [];
    return { name: decoded.errorName, args, sources: known?.sources ?? [], hint: HINTS[decoded.errorName]?.(args) };
  } catch {
    return undefined;
  }
}

/** Formats a decoded revert, such as `RateLimited(1767225600) [FrogVault]: rate limit reached; ...`. */
export function formatRevert(decoded: DecodedRevert): string {
  const args = decoded.args.map((a) => String(a)).join(", ");
  const sources = decoded.sources.length > 0 ? ` [${decoded.sources.join(" or ")}]` : "";
  return `${decoded.name}(${args})${sources}${decoded.hint ? `: ${decoded.hint}` : ""}`;
}

/** Names a FrogVault or adapter custom error, Error(string), or Panic; otherwise the error message. */
export function describeRevert(error: unknown): string {
  const data = revertData(error);
  if (data && data !== "0x") {
    const decoded = decodeRevert(data);
    return decoded ? formatRevert(decoded) : `reverted with unknown data ${data}`;
  }
  return errorMessage(error);
}
