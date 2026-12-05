import {
  decodeFunctionData,
  encodeFunctionData,
  getAddress,
  isAddress,
  maxUint256,
  size,
  sliceHex,
  zeroAddress,
  type Abi,
  type Address,
  type Hex,
} from "viem";
import { erc20Abi, frogVaultAbi, frogVaultFactoryAbi } from "@/abi";
import { findFeed, findToken, type ChainConfig } from "@/config/chains";
import { decodeSettingsSuffix } from "@/farmhands/settings/suffix";
import { formatDuration, formatUtc, shortAddress } from "./format";
import { formatBpsPercent } from "./priceCheck";
import { decodeV3Path, decodeV4PoolKey, encodeTokenPair, encodeV3Path, encodeV4PoolKey, inferRouteEncoding, isDynamicFee, routeHash, V3_FEE_TIERS } from "./route";
import { groupedUnits } from "./tokens";

/**
 * Decodes the exact calldata an owner is about to sign into a readable list of calls. Everything shown comes from the
 * bytes: the selector picks the ABI entry, the arguments are decoded, and the call is re-encoded to check that the bytes
 * are the canonical encoding. Labels (token symbols, "your vault", adapter names) are looked up from the decoded
 * addresses, never the other way round. A selector that no known ABI declares is reported as an unknown call.
 */

export interface DecodedArg {
  name: string;
  text: string;
  /** An address the text refers to, so the view can link it to the explorer. */
  address?: Address;
  /** The known name for `address`, such as "your vault" or "tUSDC". */
  label?: string;
}

export interface DecodedCall {
  target: Address;
  /** "your vault", a token symbol, an adapter name, or undefined for an unknown address. */
  targetLabel?: string;
  targetIsVault: boolean;
  value: bigint;
  data: Hex;
  /** Undefined when the selector is not one this app can decode. */
  functionName?: string;
  /** Canonical signature such as `setAdapter(address,bool)`. */
  signature?: string;
  selector?: Hex;
  args: DecodedArg[];
  /** Entries of a vault multicall or ownerExecute, decoded the same way. */
  inner?: DecodedCall[];
  /** Plain notes about this call, such as an unlimited approval. */
  notes: string[];
  /** Bytes after the canonical encoding. The hire transaction carries its Farmhand settings record here. */
  trailing?: { bytes: number; settingsHash?: Hex };
  unknown: boolean;
}

export interface CalldataContext {
  config: ChainConfig;
  /** The owner's vault. Calls to it are labelled "your vault". */
  vault?: Address;
  /** Extra token metadata, such as the vault's on-chain token reads, checked before the chain config. */
  tokens?: readonly { address: Address; symbol: string; decimals?: number }[];
}

export interface DecodedTransaction {
  calls: DecodedCall[];
  /** Facts that hold across every decoded call, read from the bytes. */
  facts: {
    approvals: number;
    ownershipChanges: number;
    withdrawals: number;
    unknownCalls: number;
    totalValue: bigint;
    /** Every call, including inner calls, targets the vault. */
    onlyVault: boolean;
  };
}

const MAX_DEPTH = 3;

const knownAbi = [
  ...frogVaultAbi.filter((item) => item.type === "function"),
  ...erc20Abi,
  ...frogVaultFactoryAbi.filter((item) => item.type === "function" && item.name === "createVault"),
] as unknown as Abi;

const same = (a: string | undefined, b: string | undefined) => Boolean(a && b && a.toLowerCase() === b.toLowerCase());

function tokenInfo(ctx: CalldataContext, address: Address): { symbol: string; decimals?: number } | undefined {
  const extra = ctx.tokens?.find((t) => same(t.address, address));
  if (extra) return { symbol: extra.symbol, decimals: extra.decimals };
  const known = findToken(ctx.config, address);
  return known ? { symbol: known.symbol, decimals: known.decimals } : undefined;
}

/** A readable name for an address: your vault, a token, an adapter, a feed or the factory. */
export function addressLabel(ctx: CalldataContext, address: Address): string | undefined {
  if (same(address, ctx.vault)) return "your vault";
  if (same(address, zeroAddress)) return "zero address";
  const token = tokenInfo(ctx, address);
  if (token) return token.symbol;
  const adapter = ctx.config.adapters.find((a) => same(a.address, address));
  if (adapter) return adapter.label;
  if (ctx.config.guardedAdapters.some((a) => same(a.address, address))) return "Guarded Uniswap v3 adapter";
  const feed = findFeed(ctx.config, address);
  if (feed) return feed.description;
  if (same(address, ctx.config.factory)) return "Frog Farm vault factory";
  if (same(address, ctx.config.farmhandOperator)) return "Frog Farm hosted operator";
  return undefined;
}

function addressArg(ctx: CalldataContext, name: string, address: Address): DecodedArg {
  const label = addressLabel(ctx, address);
  return label
    ? { name, text: `${label} ${shortAddress(address)}`, address, label }
    : { name, text: shortAddress(address), address };
}

/** Exact token amount with its symbol, or the raw integer when the token is unknown. */
export function tokenAmount(ctx: CalldataContext, token: Address, raw: bigint): string {
  const info = tokenInfo(ctx, token);
  if (raw === maxUint256) return `unlimited ${info?.symbol ?? shortAddress(token)}`;
  if (!info || info.decimals === undefined) return `${raw.toString()} base units of ${info?.symbol ?? shortAddress(token)}`;
  return `${groupedUnits(raw, info.decimals)} ${info.symbol}`;
}

function symbol(ctx: CalldataContext, token: Address): string {
  return tokenInfo(ctx, token)?.symbol ?? shortAddress(token);
}

/** Uniswap v3 fee in hundredths of a basis point as a percentage: 500 → 0.05%. */
export function v3FeePercent(fee: number): string {
  return `${Number((fee / 10_000).toFixed(4))}%`;
}

/**
 * Summarises route bytes by their encoding: a Uniswap v3 path as `tUSDC → 0.05% → tWBTC`, a token pair as
 * `tUSDC → tWBTC`, a Uniswap v4 PoolKey as its pair, fee and hooks. Returns undefined when the bytes fit none of them.
 */
export function summarizeRoute(ctx: CalldataContext, route: Hex): string | undefined {
  try {
    const encoding = inferRouteEncoding(route);
    if (encoding === "token-pair") {
      return `${symbol(ctx, getAddress(sliceHex(route, 0, 20)))} → ${symbol(ctx, getAddress(sliceHex(route, 20)))}`;
    }
    if (encoding === "uniswap-v4-poolkey") {
      const key = decodeV4PoolKey(route);
      const fee = isDynamicFee(key) ? "hook-set fee" : v3FeePercent(key.fee);
      const hooks = same(key.hooks, zeroAddress) ? "no hooks" : `hooks ${shortAddress(key.hooks)}`;
      return `Uniswap v4 pool ${symbol(ctx, key.currency0)} / ${symbol(ctx, key.currency1)} · ${fee} · ${hooks}`;
    }
    const { tokens, fees } = decodeV3Path(route);
    return tokens.map((t, i) => (i < fees.length ? `${symbol(ctx, t)} → ${v3FeePercent(fees[i])} →` : symbol(ctx, t))).join(" ");
  } catch {
    return undefined;
  }
}

/** Route bytes the app can build for a token pair on this chain. Used to name a granted route hash. */
export function candidateRoutes(config: ChainConfig, tokenIn: Address, tokenOut: Address): Hex[] {
  const routes: Hex[] = [];
  const add = (build: () => Hex) => {
    try {
      const route = build();
      if (!routes.some((r) => r.toLowerCase() === route.toLowerCase())) routes.push(route);
    } catch {
      // Not encodable for this pair.
    }
  };
  if (same(tokenIn, tokenOut)) return routes;
  add(() => encodeTokenPair(tokenIn, tokenOut));
  const fees = [
    ...(config.uniswapV3?.pools ?? [])
      .filter((p) => (same(p.token0, tokenIn) && same(p.token1, tokenOut)) || (same(p.token0, tokenOut) && same(p.token1, tokenIn)))
      .map((p) => p.fee),
    ...(config.stockTrader ? [config.stockTrader.v3Fee] : []),
    ...V3_FEE_TIERS,
  ];
  for (const fee of fees) add(() => encodeV3Path([tokenIn, tokenOut], [fee]));
  for (const pool of config.uniswapV4?.pools ?? []) {
    const { currency0, currency1 } = pool.key;
    if ((same(currency0, tokenIn) && same(currency1, tokenOut)) || (same(currency0, tokenOut) && same(currency1, tokenIn))) {
      add(() => encodeV4PoolKey(pool.key));
    }
  }
  return routes;
}

function routeHashText(ctx: CalldataContext, hash: Hex, tokenIn: Address, tokenOut: Address): string {
  const match = candidateRoutes(ctx.config, tokenIn, tokenOut).find((route) => same(routeHash(route), hash));
  const summary = match ? summarizeRoute(ctx, match) : undefined;
  return summary ? `${summary} · hash ${shortHex(hash)}` : `hash ${hash}`;
}

function shortHex(hex: Hex): string {
  return hex.length > 14 ? `${hex.slice(0, 10)}…${hex.slice(-4)}` : hex;
}

function bps(value: number | bigint): string {
  return formatBpsPercent(Number(value));
}

function date(value: bigint): string {
  return formatUtc(value);
}

type Args = readonly unknown[];

interface TokenSetting {
  token: Address;
  config: { allowed: boolean; oracleCheckDisabled: boolean; feed: Address; maxSpreadBps: number; maxStaleness: number };
}

interface GrantParams {
  operator: Address;
  adapter: Address;
  tokenIn: Address;
  tokenOut: Address;
  maxAmountPerTrade: bigint;
  totalBudget: bigint;
  expiry: bigint;
  maxExecutionsPerWindow: number;
  windowSeconds: number;
  routeHashes: readonly Hex[];
}

function describeArgs(
  functionName: string,
  args: Args,
  target: Address,
  ctx: CalldataContext,
  depth: number,
): { args: DecodedArg[]; inner?: DecodedCall[]; notes: string[] } {
  const notes: string[] = [];
  switch (functionName) {
    case "multicall": {
      const entries = args[0] as readonly Hex[];
      // OpenZeppelin Multicall delegatecalls the contract itself for each entry, so each one runs on the same target.
      const inner = entries.map((data) => decodeOne({ target, value: 0n, data }, ctx, depth + 1));
      return { args: [{ name: "calls", text: String(entries.length) }], inner, notes };
    }
    case "ownerExecute": {
      const calls = args[0] as readonly { target: Address; value: bigint; data: Hex }[];
      const inner = calls.map((c) => decodeOne(c, ctx, depth + 1));
      notes.push("Runs each call from your vault, as the vault.");
      return { args: [{ name: "calls", text: String(calls.length) }], inner, notes };
    }
    case "setAdapter": {
      const [adapter, enabled] = args as [Address, boolean];
      return { args: [addressArg(ctx, "adapter", adapter), { name: "enabled", text: enabled ? "on" : "off" }], notes };
    }
    case "setTokens": {
      const settings = args[0] as readonly TokenSetting[];
      const rows = settings.flatMap((s, i): DecodedArg[] => {
        const prefix = settings.length > 1 ? `token ${i + 1} ` : "";
        const c = s.config;
        if (!c.allowed) {
          const label = `${symbol(ctx, s.token)} · removed`;
          return [{ name: `${prefix}token`, text: `${label} ${shortAddress(s.token)}`, address: s.token, label }];
        }
        return [
          addressArg(ctx, `${prefix}token`, s.token),
          { name: `${prefix}price check`, text: c.oracleCheckDisabled ? "off" : "on" },
          addressArg(ctx, `${prefix}feed`, c.feed),
          { name: `${prefix}max spread`, text: bps(c.maxSpreadBps) },
          { name: `${prefix}max feed age`, text: formatDuration(c.maxStaleness) },
        ];
      });
      return { args: rows, notes };
    }
    case "grant": {
      const params = args[0] as readonly GrantParams[];
      const rows = params.flatMap((p, i): DecodedArg[] => {
        const prefix = params.length > 1 ? `grant ${i + 1} ` : "";
        return [
          addressArg(ctx, `${prefix}operator`, p.operator),
          addressArg(ctx, `${prefix}adapter`, p.adapter),
          { name: `${prefix}pair`, text: `${symbol(ctx, p.tokenIn)} → ${symbol(ctx, p.tokenOut)}` },
          { name: `${prefix}per-trade cap`, text: tokenAmount(ctx, p.tokenIn, p.maxAmountPerTrade) },
          { name: `${prefix}total budget`, text: tokenAmount(ctx, p.tokenIn, p.totalBudget) },
          { name: `${prefix}rate limit`, text: `${p.maxExecutionsPerWindow} trades per ${formatDuration(p.windowSeconds)}` },
          { name: `${prefix}expiry`, text: date(p.expiry) },
          ...p.routeHashes.map((h, j) => ({
            name: `${prefix}route${p.routeHashes.length > 1 ? ` ${j + 1}` : ""}`,
            text: routeHashText(ctx, h, p.tokenIn, p.tokenOut),
          })),
        ];
      });
      return { args: rows, notes };
    }
    case "revoke": {
      const ids = args[0] as readonly bigint[];
      return { args: [{ name: "grants", text: ids.length ? ids.map((id) => `#${id}`).join(", ") : "none" }], notes };
    }
    case "withdraw": {
      const [token, to, amount] = args as [Address, Address, bigint];
      return {
        args: [addressArg(ctx, "token", token), addressArg(ctx, "to", to), { name: "amount", text: tokenAmount(ctx, token, amount) }],
        notes,
      };
    }
    case "execute": {
      const [grantId, amountIn, minOut, route, deadline] = args as [bigint, bigint, bigint, Hex, bigint];
      let tokenIn: Address | undefined;
      let tokenOut: Address | undefined;
      try {
        if (inferRouteEncoding(route) === "token-pair") {
          tokenIn = getAddress(sliceHex(route, 0, 20));
          tokenOut = getAddress(sliceHex(route, 20));
        } else if (inferRouteEncoding(route) === "uniswap-v3-path") {
          const { tokens } = decodeV3Path(route);
          tokenIn = tokens[0];
          tokenOut = tokens[tokens.length - 1];
        }
      } catch {
        // Unknown route shape: amounts stay raw.
      }
      return {
        args: [
          { name: "grant", text: `#${grantId}` },
          { name: "amount in", text: tokenIn ? tokenAmount(ctx, tokenIn, amountIn) : amountIn.toString() },
          { name: "minimum out", text: tokenOut ? tokenAmount(ctx, tokenOut, minOut) : minOut.toString() },
          { name: "route", text: summarizeRoute(ctx, route) ?? `${size(route)} bytes ${route}` },
          { name: "deadline", text: date(deadline) },
        ],
        notes,
      };
    }
    case "transferOwnership": {
      notes.push("Hands control of the vault to another address once it accepts.");
      return { args: [addressArg(ctx, "new owner", args[0] as Address)], notes };
    }
    case "createVault":
      return { args: [addressArg(ctx, "owner", args[0] as Address)], notes };
    case "transfer": {
      const [to, amount] = args as [Address, bigint];
      return { args: [addressArg(ctx, "to", to), { name: "amount", text: tokenAmount(ctx, target, amount) }], notes };
    }
    case "approve": {
      const [spender, amount] = args as [Address, bigint];
      if (amount === maxUint256) notes.push("Unlimited approval.");
      return { args: [addressArg(ctx, "spender", spender), { name: "amount", text: tokenAmount(ctx, target, amount) }], notes };
    }
    case "transferFrom": {
      const [from, to, amount] = args as [Address, Address, bigint];
      return {
        args: [addressArg(ctx, "from", from), addressArg(ctx, "to", to), { name: "amount", text: tokenAmount(ctx, target, amount) }],
        notes,
      };
    }
    default:
      return {
        args: args.map((a, i) => ({
          name: `arg ${i + 1}`,
          text: typeof a === "string" && isAddress(a) ? shortAddress(a) : typeof a === "object" ? JSON.stringify(a, (_k, v) => (typeof v === "bigint" ? v.toString() : v)) : String(a),
        })),
        notes,
      };
  }
}

function signatureOf(functionName: string, args: Args): string | undefined {
  const item = (knownAbi as readonly { type: string; name?: string; inputs?: readonly { type: string; components?: unknown }[] }[])
    .find((entry) => entry.type === "function" && entry.name === functionName && (entry.inputs?.length ?? 0) === args.length);
  if (!item) return undefined;
  const type = (input: { type: string; components?: unknown }): string => {
    if (!input.type.startsWith("tuple")) return input.type;
    const components = input.components as { type: string; components?: unknown }[];
    return `(${components.map(type).join(",")})${input.type.slice(5)}`;
  };
  return `${functionName}(${(item.inputs ?? []).map(type).join(",")})`;
}

function valueNote(value: bigint, ctx: CalldataContext, depth: number): string[] {
  if (value === 0n) return [];
  const native = ctx.config.chain.nativeCurrency;
  const amount = `${groupedUnits(value, native.decimals)} ${native.symbol}`;
  return [depth === 0 ? `Sends ${amount} with this call.` : `Sends ${amount} from the vault.`];
}

function decodeOne(call: { target: Address; value: bigint; data: Hex }, ctx: CalldataContext, depth: number): DecodedCall {
  const target = getAddress(call.target);
  const base = {
    target,
    targetLabel: addressLabel(ctx, target),
    targetIsVault: same(target, ctx.vault),
    value: call.value,
    data: call.data,
  };
  if (call.data === "0x" || size(call.data) === 0) {
    return { ...base, args: [], notes: call.value > 0n ? ["Sends native value with no call data."] : ["Empty call."], unknown: false };
  }
  const selector = size(call.data) >= 4 ? sliceHex(call.data, 0, 4) : undefined;
  if (depth > MAX_DEPTH) return { ...base, selector, args: [], notes: ["Nested too deep to decode here."], unknown: true };
  let decoded: { functionName: string; args?: Args };
  let canonical: Hex;
  try {
    decoded = decodeFunctionData({ abi: knownAbi, data: call.data }) as { functionName: string; args?: Args };
    canonical = encodeFunctionData({ abi: knownAbi, functionName: decoded.functionName, args: decoded.args ?? [] } as never);
  } catch {
    return { ...base, selector, args: [], notes: valueNote(call.value, ctx, depth), unknown: true };
  }
  if (!call.data.toLowerCase().startsWith(canonical.toLowerCase())) {
    return { ...base, selector, args: [], notes: ["The bytes are not the canonical encoding of this call."], unknown: true };
  }
  const args = decoded.args ?? [];
  const described = describeArgs(decoded.functionName, args, target, ctx, depth);
  described.notes.push(...valueNote(call.value, ctx, depth));
  let trailing: DecodedCall["trailing"];
  if (call.data.length > canonical.length) {
    const extra = sliceHex(call.data, size(canonical));
    let settingsHash: Hex | undefined;
    try {
      settingsHash = depth === 0 ? decodeSettingsSuffix(extra).settingsHash : undefined;
    } catch {
      settingsHash = undefined;
    }
    trailing = { bytes: size(extra), settingsHash };
    // Only the top-level hire call may carry the settings record. Anything else after an inner call is unexplained.
    if (!settingsHash) {
      return { ...base, selector, functionName: decoded.functionName, signature: signatureOf(decoded.functionName, args), ...described, notes: [...described.notes, "Extra bytes follow this call."], trailing, unknown: true };
    }
  }
  return {
    ...base,
    selector,
    functionName: decoded.functionName,
    signature: signatureOf(decoded.functionName, args),
    ...described,
    trailing,
    unknown: false,
  };
}

function flatten(calls: readonly DecodedCall[]): DecodedCall[] {
  return calls.flatMap((c) => [c, ...flatten(c.inner ?? [])]);
}

/** Decodes one transaction: its target, native value and the exact calldata that will be signed. */
export function decodeTransaction(tx: { to: Address; value?: bigint; data: Hex }, ctx: CalldataContext): DecodedTransaction {
  const top = decodeOne({ target: tx.to, value: tx.value ?? 0n, data: tx.data }, ctx, 0);
  const all = flatten([top]);
  const leaves = all.filter((c) => !c.inner);
  return {
    calls: [top],
    facts: {
      approvals: all.filter((c) => c.functionName === "approve").length,
      ownershipChanges: all.filter((c) => c.functionName === "transferOwnership" || c.functionName === "acceptOwnership").length,
      withdrawals: all.filter((c) => c.functionName === "withdraw").length,
      unknownCalls: all.filter((c) => c.unknown).length,
      totalValue: top.value,
      onlyVault: Boolean(ctx.vault) && leaves.every((c) => c.targetIsVault) && top.targetIsVault,
    },
  };
}

/** One short line of facts read from the bytes, such as "No token approval. No ownership change. No value sent." */
export function transactionFacts(tx: DecodedTransaction, nativeSymbol: string): string[] {
  const { facts } = tx;
  const lines: string[] = [];
  if (facts.unknownCalls > 0) lines.push(`${facts.unknownCalls} ${facts.unknownCalls === 1 ? "call" : "calls"} could not be decoded. Check the raw bytes.`);
  lines.push(facts.approvals === 0 ? "No token approval." : `${facts.approvals} token ${facts.approvals === 1 ? "approval" : "approvals"}.`);
  lines.push(facts.ownershipChanges === 0 ? "No ownership change." : "Changes the vault owner.");
  lines.push(facts.totalValue === 0n ? "No value sent." : `Sends ${facts.totalValue.toString()} base units of ${nativeSymbol}.`);
  if (facts.onlyVault) lines.push("Every call goes to your vault.");
  return lines;
}
