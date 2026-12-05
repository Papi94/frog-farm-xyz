import { getAbiItem, toFunctionSelector, toFunctionSignature, type Address, type Hex } from "viem";
import { frogVaultAbi } from "@/abi";
import { DEFAULT_SPREAD_BPS, getChainConfig } from "@/config/chains";
import type { GuardProfile } from "./priceCheck";
import { formatBps, formatDuration, formatRawAmount, formatRelative, formatTimestamp } from "./format";
import { defaultFarmhandEligibility } from "./policy";
import { formatRoute } from "./route";
import {
  DEFAULT_MAX_EXECUTIONS_PER_WINDOW,
  DEFAULT_WINDOW_SECONDS,
  buildSetupCalls,
  encodeGrant,
  encodeMulticall,
  encodeRevoke,
  exceedsDefaultRate,
  type FloorResult,
  type GrantParamsInput,
  type SetupInput,
  type TokenConfigInput,
  type VaultCall,
} from "./vaultCalls";

export interface TokenMeta {
  symbol: string;
  decimals: number | undefined;
}

export interface PreviewContext {
  chainId: number;
  chainName: string;
  vault: Address;
  nowSeconds: bigint;
  tokenMeta: (token: Address) => TokenMeta | undefined;
  feedLabel: (feed: Address) => string | undefined;
  adapterLabel: (adapter: Address) => string | undefined;
  /** Route bytes by lower-case route hash, so the preview can show the path next to each hash. */
  routesByHash: ReadonlyMap<string, Hex>;
  /** Current on-chain token settings, for tokens the batch does not change. */
  existingTokenConfig?: (token: Address) => TokenConfigInput | undefined;
  /** Oracle floor for one max-size trade per new grant, in grant order, from a simulation. */
  floors?: readonly (FloorResult | { error: string })[];
  /** Id the first new grant will get (vault.nextGrantId). */
  firstGrantId?: bigint;
  /** Grants already on the vault, to flag new grants that duplicate an active one. */
  existingGrants?: readonly ExistingGrant[];
  /** The chain's guarded adapters with their profiles; defaults to the chain config's list. */
  guardedAdapters?: readonly GuardProfile[];
}

export interface ExistingGrant {
  id: bigint;
  operator: Address;
  adapter: Address;
  tokenIn: Address;
  tokenOut: Address;
  expiry: bigint;
  revoked: boolean;
}

const sameAddress = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Active grants (not revoked, not expired) with the same operator, adapter, and token pair as `g`. */
export function overlappingActiveGrants(
  g: Pick<ExistingGrant, "operator" | "adapter" | "tokenIn" | "tokenOut">,
  existing: readonly ExistingGrant[],
  nowSeconds: bigint,
): ExistingGrant[] {
  return existing.filter(
    (e) =>
      !e.revoked &&
      e.expiry >= nowSeconds &&
      sameAddress(e.operator, g.operator) &&
      sameAddress(e.adapter, g.adapter) &&
      sameAddress(e.tokenIn, g.tokenIn) &&
      sameAddress(e.tokenOut, g.tokenOut),
  );
}

export interface PreviewField {
  label: string;
  value: string;
  warning?: string;
}

export interface PreviewItem {
  title: string;
  fields: PreviewField[];
}

export interface PreviewCall {
  index: number;
  functionName: VaultCall["functionName"];
  signature: string;
  selector: Hex;
  data: Hex;
  /** Scalar arguments (setAdapter) or one item per array element (setTokens, grant). */
  items: PreviewItem[];
}

export interface SetupPreview {
  chainId: number;
  chainName: string;
  target: Address;
  signature: string;
  selector: Hex;
  data: Hex;
  calls: PreviewCall[];
  warnings: string[];
}

function signatureOf(name: VaultCall["functionName"] | "multicall") {
  const item = getAbiItem({ abi: frogVaultAbi, name });
  const signature = toFunctionSignature(item);
  return { signature, selector: toFunctionSelector(signature) };
}

function tokenLabel(ctx: PreviewContext, token: Address): string {
  const meta = ctx.tokenMeta(token);
  if (!meta) return `${token} (unknown token)`;
  const decimals = meta.decimals === undefined ? "decimals unknown" : `${meta.decimals} decimals`;
  return `${token} (${meta.symbol}, ${decimals})`;
}

function symbolOf(ctx: PreviewContext, token: Address): string {
  return ctx.tokenMeta(token)?.symbol ?? token;
}

/** Builds an exact, human-readable description of every call in the owner's setup multicall. */
export function buildSetupPreview(input: SetupInput, ctx: PreviewContext): SetupPreview {
  return buildPreview(input, ctx, buildSetupCalls(input));
}

export function replacementCalls(id: bigint, grant: GrantParamsInput): VaultCall[] {
  return [
    { functionName: "revoke", data: encodeRevoke([id]) },
    { functionName: "grant", data: encodeGrant([grant]) },
  ];
}

export function buildReplacementPreview(id: bigint, grant: GrantParamsInput, ctx: PreviewContext): SetupPreview {
  const input: SetupInput = { adapter: grant.adapter, adapterEnabled: true, tokens: [], grants: [grant] };
  return buildPreview(input, ctx, replacementCalls(id, grant), id);
}

function buildPreview(input: SetupInput, ctx: PreviewContext, calls: VaultCall[], revokedId?: bigint): SetupPreview {
  const outer = signatureOf("multicall");
  const warnings: string[] = [];

  const batchTokenConfig = new Map(input.tokens.map((s) => [s.token.toLowerCase(), s.config]));
  const configAfter = (token: Address) => batchTokenConfig.get(token.toLowerCase()) ?? ctx.existingTokenConfig?.(token);

  const previewCalls: PreviewCall[] = calls.map((call, index) => {
    const { signature, selector } = signatureOf(call.functionName);
    const base = { index, functionName: call.functionName, signature, selector, data: call.data };

    if (call.functionName === "revoke") {
      return { ...base, items: [{ title: "arguments", fields: [{ label: "grantIds[0]", value: String(revokedId) }] }] };
    }

    if (call.functionName === "setAdapter") {
      const label = ctx.adapterLabel(input.adapter);
      return {
        ...base,
        items: [
          {
            title: "arguments",
            fields: [
              {
                label: "adapter",
                value: label ? `${input.adapter} (${label})` : input.adapter,
                warning: label ? undefined : "Adapter is not in this chain's configuration. Verify the deployment.",
              },
              { label: "enabled", value: String(input.adapterEnabled) },
            ],
          },
        ],
      };
    }

    if (call.functionName === "setTokens") {
      return {
        ...base,
        items: input.tokens.map((s, i) => {
          const c = s.config;
          const feedName = ctx.feedLabel(c.feed);
          const fields: PreviewField[] = [
            { label: "token", value: tokenLabel(ctx, s.token) },
            { label: "allowed", value: String(c.allowed) },
            {
              label: "oracleCheckDisabled",
              value: String(c.oracleCheckDisabled),
              warning: c.oracleCheckDisabled
                ? "Price check off: the vault sets no Chainlink floor for this token. Farmhands bound each trade by a fresh venue quote less your slippage limit."
                : undefined,
            },
            {
              label: "feed",
              value: feedName ? `${c.feed} (${feedName})` : c.feed,
              warning:
                !c.oracleCheckDisabled && c.allowed && !feedName
                  ? "Feed is not in this chain's configuration. Verify it quotes this token in USD."
                  : undefined,
            },
            {
              label: "maxSpreadBps",
              value: formatBps(c.maxSpreadBps),
              warning:
                !c.oracleCheckDisabled && c.maxSpreadBps > DEFAULT_SPREAD_BPS
                  ? `Above the recommended ${DEFAULT_SPREAD_BPS} bps; default Farmhands refuse this token.`
                  : undefined,
            },
            { label: "maxStaleness", value: `${c.maxStaleness} s (${formatDuration(c.maxStaleness)})` },
          ];
          if (c.oracleCheckDisabled) {
            warnings.push(`${symbolOf(ctx, s.token)}: price check off. Swaps have no on-chain oracle floor; Farmhands use your slippage limit below a fresh venue quote.`);
          }
          return { title: `settings[${i}]`, fields };
        }),
      };
    }

    // grant
    return {
      ...base,
      items: input.grants.map((g, i) => {
        const inMeta = ctx.tokenMeta(g.tokenIn);
        const outMeta = ctx.tokenMeta(g.tokenOut);
        const adapterName = ctx.adapterLabel(g.adapter);
        const fields: PreviewField[] = [
          { label: "operator", value: g.operator },
          { label: "adapter", value: adapterName ? `${g.adapter} (${adapterName})` : g.adapter },
          { label: "tokenIn", value: tokenLabel(ctx, g.tokenIn) },
          { label: "tokenOut", value: tokenLabel(ctx, g.tokenOut) },
          { label: "maxAmountPerTrade", value: formatRawAmount(g.maxAmountPerTrade, inMeta?.decimals, inMeta?.symbol) },
          { label: "totalBudget", value: formatRawAmount(g.totalBudget, inMeta?.decimals, inMeta?.symbol) },
          {
            label: "expiry",
            value: `${formatTimestamp(g.expiry)}, ${formatRelative(g.expiry, ctx.nowSeconds)}`,
          },
          { label: "maxExecutionsPerWindow", value: String(g.maxExecutionsPerWindow) },
          { label: "windowSeconds", value: `${g.windowSeconds} s (${formatDuration(g.windowSeconds)})` },
        ];
        g.routeHashes.forEach((h, j) => {
          const path = ctx.routesByHash.get(h.toLowerCase());
          let route = "route bytes not known to this UI";
          if (path) {
            try {
              route = `${formatRoute(path, (t) => symbolOf(ctx, t))} = ${path}`;
            } catch {
              route = `undecodable route ${path}`;
            }
          }
          fields.push({ label: `routeHashes[${j}]`, value: `${h} (${route})` });
        });

        const idText = ctx.firstGrantId === undefined ? "<new grant id>" : (ctx.firstGrantId + BigInt(i)).toString();
        const window = formatDuration(g.windowSeconds);
        fields.push({
          label: "rate limit (GrantRateLimitSet)",
          value:
            `emits GrantRateLimitSet(${idText}, ${g.maxExecutionsPerWindow}, ${g.windowSeconds}): at most ` +
            `${g.maxExecutionsPerWindow} successful executions per ${window} window, up to ` +
            `${g.maxExecutionsPerWindow * 2} around a window boundary; reverted executions do not count`,
          warning: exceedsDefaultRate(g.maxExecutionsPerWindow, g.windowSeconds)
            ? `Above the recommended ${DEFAULT_MAX_EXECUTIONS_PER_WINDOW} executions per ${formatDuration(DEFAULT_WINDOW_SECONDS)}.`
            : undefined,
        });

        const floor = ctx.floors?.[i];
        let floorValue = "not simulated";
        let floorWarning: string | undefined;
        if (floor && "error" in floor) {
          floorValue = `unavailable: ${floor.error}`;
        } else if (floor && !floor.oracleChecked) {
          floorValue = "none (price check off for a token in this grant)";
          floorWarning = "No oracle floor: each trade's minimum output comes from a fresh venue quote less your slippage limit, and the vault requires it to be above zero.";
        } else if (floor) {
          floorValue = `${formatRawAmount(floor.floor, outMeta?.decimals, outMeta?.symbol)} for ${formatRawAmount(
            g.maxAmountPerTrade,
            inMeta?.decimals,
            inMeta?.symbol,
          )} in`;
        }
        fields.push({ label: "oracle floor (one max trade, now)", value: floorValue, warning: floorWarning });

        const eligibility = defaultFarmhandEligibility([
          { label: inMeta?.symbol ?? g.tokenIn, config: configAfter(g.tokenIn) },
          { label: outMeta?.symbol ?? g.tokenOut, config: configAfter(g.tokenOut) },
        ], undefined, {
          chainId: ctx.chainId, adapter: g.adapter,
          guardedAdapters: ctx.guardedAdapters ?? getChainConfig(ctx.chainId)?.guardedAdapters ?? [],
        });
        fields.push({
          label: "default Farmhand",
          value: eligibility.eligible
            ? eligibility.notes.length ? `eligible. ${eligibility.notes.join(" ")}` : "eligible"
            : "will refuse this grant",
          warning: eligibility.eligible ? undefined : eligibility.reasons.join(" "),
        });

        const overlaps = overlappingActiveGrants(g, ctx.existingGrants ?? [], ctx.nowSeconds).filter((grant) => grant.id !== revokedId);
        if (overlaps.length > 0) {
          const ids = overlaps.map((e) => `#${e.id.toString()}`).join(", ");
          fields.push({
            label: "existing active grants",
            value: `${ids} (same operator, adapter, tokenIn and tokenOut)`,
            warning:
              "This adds a second, independent per-trade cap and budget for the same operator and pair. Revoke the existing grant first unless you intend to raise the operator's total allowance.",
          });
          warnings.push(
            `params[${i}] duplicates active grant ${ids}: the operator's total budget for ${symbolOf(ctx, g.tokenIn)} -> ${symbolOf(ctx, g.tokenOut)} would add up.`,
          );
        }

        const id = ctx.firstGrantId === undefined ? "" : ` (grant #${(ctx.firstGrantId + BigInt(i)).toString()})`;
        return { title: `params[${i}]${id}`, fields };
      }),
    };
  });

  return {
    chainId: ctx.chainId,
    chainName: ctx.chainName,
    target: ctx.vault,
    signature: outer.signature,
    selector: outer.selector,
    data: encodeMulticall(calls.map((c) => c.data)),
    calls: previewCalls,
    warnings,
  };
}

/** Plain-text rendering of a preview, used for copy/export and tests. */
export function previewToText(preview: SetupPreview): string {
  const lines: string[] = [
    `Owner transaction on ${preview.chainName} (chain ${preview.chainId})`,
    `to: ${preview.target}`,
    `function: ${preview.signature} [${preview.selector}] with ${preview.calls.length} calls`,
  ];
  for (const w of preview.warnings) lines.push(`WARNING: ${w}`);
  for (const call of preview.calls) {
    lines.push("");
    lines.push(`Call ${call.index + 1} of ${preview.calls.length}: ${call.signature} [${call.selector}]`);
    for (const item of call.items) {
      lines.push(`  ${item.title}`);
      for (const f of item.fields) {
        lines.push(`    ${f.label}: ${f.value}`);
        if (f.warning) lines.push(`      ! ${f.warning}`);
      }
    }
    lines.push(`  calldata: ${call.data}`);
  }
  lines.push("");
  lines.push(`multicall calldata: ${preview.data}`);
  return lines.join("\n");
}
