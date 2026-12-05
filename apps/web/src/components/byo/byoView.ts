import { formatUnits, parseUnits, type Address, type Hex } from "viem";
import manifest from "../../../public/agents/v1/manifest.json";
import {
  formatCatalogField,
  formatUtcClock,
  formatUtcDay,
  renderCatalogReason,
  type ReportField,
} from "@/components/plan";
import { durationLabel, type StatusKind } from "@/components/ui";
import { getChainConfig } from "@/config/chains";
import { BYO_RELEASE_SIGNED, REPO_URL } from "@/config/repo";
import {
  parseProposalPayload,
  type GrantFields,
  type ProposalKind,
  type ProposalPayload,
  type ProposalReason,
} from "@/lib/byo/bundle";
import type { GrantTightening, reviewPairingFragment, reviewProposalFragment } from "@/lib/byo/proposal";
import { ADAPTER_ENABLE_KIND, parseAdapterEnablePayload } from "@/lib/byo/adapterProposal";
import { pinnedDeployment, type BlockCode, type Risk } from "@/lib/byo/risk";
import { parseAmount, shortAddress } from "@/lib/format";
import type { ProposalsPageProposal } from "@/lib/indexer/generated";
import {
  ORACLE_CHECK_REQUIRED_TEXT,
  UNBOUNDED_PRICE_MAINNET_TEXT,
  UNBOUNDED_PRICE_TESTNET_TEXT,
  type PriceBound,
} from "@/lib/priceCheck";
import { same } from "@/lib/reports/envelopes";
import { decodePayloadBytes } from "@/lib/reports/payload";
import { ADAPTER_KIND_LABEL, adapterHeadline } from "./adapterView";

/** Mandatory plain-language notice parts shown wherever owners set up or pair a BYO agent. */
export const BYO_NO_LIABILITY_PARTS = {
  custody:
    "Frog Farm does not create, see, store, back up, or recover your agent's keys or wallets. You choose, create, and secure them, and you are responsible for them.",
  liability:
    "Permissions limit what your agent can do with your vault. They do not protect the agent's own wallet, its gas, or anything else that wallet holds. Frog Farm accepts no liability for losses caused by a wallet, key, signer, or agent you bring.",
  action:
    "Use a new, dedicated, low-balance address, never your owner wallet, and start on testnet.",
} as const;

export const BYO_NO_LIABILITY_NOTICE = `${BYO_NO_LIABILITY_PARTS.custody} ${BYO_NO_LIABILITY_PARTS.liability} ${BYO_NO_LIABILITY_PARTS.action}`;

/** Concise two-line responsibility summary shown before signing at pairing, paired with an expandable full notice. */
export const BYO_NO_LIABILITY_SUMMARY =
  "Your agent wallet is yours to create and secure. Frog Farm accepts no liability for losses caused by a wallet, key, signer, or agent you bring.";

export const BYO_WORST_CASE_LINE =
  "Worst case through these limits is your total budget times the combined spread, plus any drop in what it buys, plus gas you send to the agent.";

export interface ByoAssetSummary {
  input: { symbol: string; decimals: number };
  output: { symbol: string; decimals: number };
  adapter: { name: string; address: string };
}

export interface TightenDraft {
  maxAmountPerTrade: string;
  totalBudget: string;
  maxExecutionsPerWindow: string;
  windowHours: string;
  expiryHoursFromNow: string;
  expiryUnix: string;
}

const TAMPERED_CODES = new Set<BlockCode>([
  "bad-signature",
  "signer-mismatch",
  "payload-hash-mismatch",
  "malformed",
  "text-invalid",
  "payload-invalid",
  "payload-too-large",
  "unknown-kind",
  "nonzero-playbook",
  "operator-equals-reporter",
]);

/** Extracts the raw `#fragment` (or bare base64url token) from a full URL or pasted fragment. Never parses payloads. */
export function extractFragmentInput(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const hashIndex = trimmed.indexOf("#");
  if (hashIndex >= 0) return trimmed.slice(hashIndex);
  return trimmed;
}

export function isTamperedCode(code: BlockCode): boolean {
  return TAMPERED_CODES.has(code);
}

export interface BlockExplanation {
  heading: string;
  detail: string;
  isTampered: boolean;
  needsWalletOrNetwork: boolean;
}

export function describeBlockCode(code: BlockCode, options?: { targetChainName?: string }): BlockExplanation {
  if (isTamperedCode(code)) {
    const detailByCode: Partial<Record<BlockCode, string>> = {
      "bad-signature": "The signature in this link is invalid. Frog Farm will not build this. Ask your agent to create a fresh link.",
      "signer-mismatch": "The signature does not match the addresses in this link. Frog Farm will not build this. Ask your agent to create a fresh link and match the 4-word code.",
      "payload-hash-mismatch": "The plan inside this link does not match what your agent signed. Frog Farm will not build this. Ask your agent for a new link.",
      "operator-equals-reporter": "The agent operator and reporter cannot share one wallet address. Frog Farm will not build this. Ask your agent to pair with two separate wallets.",
    };
    return {
      heading: "This link was changed.",
      detail:
        detailByCode[code] ??
        "This link could not be verified as signed. Frog Farm will not build this. Ask your agent to create a fresh link.",
      isTampered: true,
      needsWalletOrNetwork: false,
    };
  }

  switch (code) {
    case "adapter-not-reviewed":
      return {
        heading: "Frog Farm will not build this.",
        detail: "This request names a swap adapter that Frog Farm has not reviewed for this network.",
        isTampered: false,
        needsWalletOrNetwork: false,
      };
    case "adapter-disabled":
      return {
        heading: "Frog Farm will not build this.",
        detail: "The swap adapter named in this request is turned off on your vault.",
        isTampered: false,
        needsWalletOrNetwork: false,
      };
    case "token-not-reviewed":
      return {
        heading: "Frog Farm will not build this.",
        detail: "This token pair is not on the reviewed list for this network.",
        isTampered: false,
        needsWalletOrNetwork: false,
      };
    case "oracle-policy":
      return {
        heading: "Frog Farm will not build this.",
        detail: "These token settings do not keep the Chainlink price check enabled within the default spread.",
        isTampered: false,
        needsWalletOrNetwork: false,
      };
    case "unbounded-price":
      return {
        heading: "No on-chain price bound on mainnet.",
        detail: UNBOUNDED_PRICE_MAINNET_TEXT,
        isTampered: false,
        needsWalletOrNetwork: false,
      };
    case "oracle-check-required":
      return {
        heading: "Price check required on this route.",
        detail: ORACLE_CHECK_REQUIRED_TEXT,
        isTampered: false,
        needsWalletOrNetwork: false,
      };
    case "agent-adapter-disabled":
      return {
        heading: "Frog Farm will not build this.",
        detail: "This permission names an adapter your agent built, and it is not turned on for this vault. Approve the adapter request first.",
        isTampered: false,
        needsWalletOrNetwork: false,
      };
    case "agent-adapter-checks":
      return {
        heading: "Frog Farm will not build this.",
        detail: "This permission names an adapter your agent built, and it no longer passes every check your browser runs. Open Adapters to see why.",
        isTampered: false,
        needsWalletOrNetwork: false,
      };
    case "agent-adapter-changed":
      return {
        heading: "Frog Farm will not build this.",
        detail: "The code of the adapter your agent built changed after you turned it on. Disable it on the Adapters page.",
        isTampered: false,
        needsWalletOrNetwork: false,
      };
    case "agent-adapter-price":
      return {
        heading: "Frog Farm will not build this.",
        detail: "Frog Farm could not read a fresh price for the token this permission spends, so it cannot set Careful limits. Try again later.",
        isTampered: false,
        needsWalletOrNetwork: false,
      };
    case "route-not-reviewed":
      return {
        heading: "Frog Farm will not build this.",
        detail: "This request includes a swap route that Frog Farm has not reviewed.",
        isTampered: false,
        needsWalletOrNetwork: false,
      };
    case "operator-is-owner":
      return {
        heading: "Frog Farm will not build this.",
        detail: "Your agent cannot use your owner wallet as its operator address.",
        isTampered: false,
        needsWalletOrNetwork: false,
      };
    case "operator-is-vault":
      return {
        heading: "Frog Farm will not build this.",
        detail: "Your agent cannot use your vault contract as its operator address.",
        isTampered: false,
        needsWalletOrNetwork: false,
      };
    case "operator-is-house":
      return {
        heading: "Frog Farm will not build this.",
        detail: "This operator address belongs to a built-in Frog Farm operator, not your own agent.",
        isTampered: false,
        needsWalletOrNetwork: false,
      };
    case "operator-has-code":
      return {
        heading: "Frog Farm will not build this.",
        detail: "Your agent operator must be a dedicated externally owned wallet, not a smart contract.",
        isTampered: false,
        needsWalletOrNetwork: false,
      };
    case "grant-operator-mismatch":
      return {
        heading: "Frog Farm will not build this.",
        detail: "The existing permission on your vault belongs to a different operator than this request.",
        isTampered: false,
        needsWalletOrNetwork: false,
      };
    case "reporter-not-authorized":
      return {
        heading: "Frog Farm will not build this.",
        detail: "The reporter wallet that signed this request does not hold a current authorization on a live permission for your vault.",
        isTampered: false,
        needsWalletOrNetwork: false,
      };
    case "unsupported-deployment":
      return {
        heading: "Frog Farm will not build this.",
        detail: "Bring your own agent is not deployed on this network yet. Pick a live testnet in the top bar.",
        isTampered: false,
        needsWalletOrNetwork: true,
      };
    case "unverified-vault":
      return {
        heading: "Frog Farm will not build this.",
        detail: "This vault address was not confirmed from the configured Frog Farm factory on this network.",
        isTampered: false,
        needsWalletOrNetwork: false,
      };
    case "chain-mismatch":
      return {
        heading: "Frog Farm will not build this.",
        detail: options?.targetChainName
          ? `This link was signed for ${options.targetChainName}. Pick ${options.targetChainName} in the top bar, then reopen this link.`
          : "This link was signed for a different network. Pick that network in the top bar, then reopen this link.",
        isTampered: false,
        needsWalletOrNetwork: true,
      };
    case "vault-mismatch":
      return {
        heading: "Frog Farm will not build this.",
        detail: "This link was signed for a different vault address than the one currently selected.",
        isTampered: false,
        needsWalletOrNetwork: true,
      };
    case "owner-mismatch":
      return {
        heading: "Frog Farm will not build this.",
        detail: "The connected wallet does not own this vault. Pick the vault owner wallet in your browser wallet, then reopen this link.",
        isTampered: false,
        needsWalletOrNetwork: true,
      };
    case "expired":
      return {
        heading: "Frog Farm will not build this.",
        detail: "This link has expired. Ask your agent to create a fresh link.",
        isTampered: false,
        needsWalletOrNetwork: false,
      };
    case "clock-skew":
      return {
        heading: "Frog Farm will not build this.",
        detail: "This link timestamp is too far ahead of your clock. Ask your agent to create a fresh link.",
        isTampered: false,
        needsWalletOrNetwork: false,
      };
    case "grant-expired":
      return {
        heading: "Frog Farm will not build this.",
        detail: "The end date in this permission has already passed. Ask your agent for a fresh link.",
        isTampered: false,
        needsWalletOrNetwork: false,
      };
    case "invalid-tightening":
      return {
        heading: "Frog Farm will not build this.",
        detail: "Edited limits must stay at or below what your agent asked for.",
        isTampered: false,
        needsWalletOrNetwork: false,
      };
    case "simulation-failed":
      return {
        heading: "Frog Farm will not build this.",
        detail: "Simulating this exact transaction on-chain reverted. Nothing was sent.",
        isTampered: false,
        needsWalletOrNetwork: false,
      };
    case "replace-required":
      return {
        heading: "Replace current plan required.",
        detail: "This vault already has active trading permissions. Confirm replacing them in the same transaction.",
        isTampered: false,
        needsWalletOrNetwork: false,
      };
    case "state-unavailable":
      return {
        heading: "Frog Farm will not build this.",
        detail: "Could not read the current vault state from the network right now. Reload this page in a moment.",
        isTampered: false,
        needsWalletOrNetwork: true,
      };
    default:
      return {
        heading: "Frog Farm will not build this.",
        detail: "This request could not be verified. Ask your agent to create a fresh link.",
        isTampered: false,
        needsWalletOrNetwork: false,
      };
  }
}

export function riskStatusKind(risk: Risk | "Blocked"): StatusKind {
  switch (risk) {
    case "Routine":
      return "success";
    case "Check carefully":
      return "warning";
    case "Dangerous":
    case "Blocked":
      return "danger";
  }
}

export interface PriceBoundDisplay {
  label: string;
  kind: StatusKind;
  tileNote: string;
  finePrint: string;
  warningText?: string;
}

/**
 * Translates lib/byo's PriceBound ("vault-floor" | "guard-twap" | "unbounded") into honest, chain-aware badge
 * and warning copy. Fails closed when `bound` is absent rather than claiming Chainlink protection.
 */
export function describePriceBound(bound?: PriceBound, testnet = true): PriceBoundDisplay {
  switch (bound) {
    case "unbounded":
      if (!testnet) {
        return {
          label: "No on-chain price bound",
          kind: "danger",
          tileNote: "Unbounded on-chain · blocked on mainnet",
          finePrint: "Unbounded on-chain · blocked on mainnet",
          warningText: UNBOUNDED_PRICE_MAINNET_TEXT,
        };
      }
      return {
        label: "No on-chain price bound",
        kind: "warning",
        tileNote: "Unbounded on-chain · testnet only",
        finePrint: "Unbounded on-chain · testnet only",
        warningText: UNBOUNDED_PRICE_TESTNET_TEXT,
      };
    case "guard-twap":
      return {
        label: "Guarded TWAP",
        kind: "info",
        tileNote: "Guarded adapter TWAP slippage floor",
        finePrint: "Guarded adapter TWAP slippage floor",
      };
    case "vault-floor":
      return {
        label: "Chainlink checked",
        kind: "neutral",
        tileNote: "Chainlink price check active",
        finePrint: "Vault Chainlink price floor",
      };
    default:
      return {
        label: "Price bound unknown",
        kind: "danger",
        tileNote: "Price bound could not be verified",
        finePrint: "Price bound could not be verified",
        warningText:
          "Frog Farm could not confirm what bounds fills on-chain for this request. Reopen the link before signing.",
      };
  }
}

/** Formats a raw token amount cleanly for display, removing insignificant trailing fractional zeros. */
export function formatCleanTokenAmount(raw: bigint, decimals: number, symbol: string): string {
  const formatted = formatUnits(raw, decimals);
  const trimmed = formatted.includes(".") ? formatted.replace(/\.?0+$/, "") : formatted;
  return `${trimmed} ${symbol}`;
}

export function formatGrantEndDate(expiry: bigint): string {
  return `${formatUtcDay(expiry)} · ${formatUtcClock(expiry)}`;
}

export function formatByoGrantDetails(
  grant: GrantFields,
  assets: ByoAssetSummary | undefined,
  nowSeconds?: bigint,
) {
  const inSym = assets?.input.symbol ?? shortAddress(grant.tokenIn);
  const outSym = assets?.output.symbol ?? shortAddress(grant.tokenOut);
  const inDec = assets?.input.decimals;
  const maxPerTradeLabel = inDec !== undefined ? formatCleanTokenAmount(grant.maxAmountPerTrade, inDec, inSym) : `${grant.maxAmountPerTrade.toString()} raw`;
  const totalBudgetLabel = inDec !== undefined ? formatCleanTokenAmount(grant.totalBudget, inDec, inSym) : `${grant.totalBudget.toString()} raw`;
  const pairLabel = `${inSym} to ${outSym}`;
  const rateLabel = `${grant.maxExecutionsPerWindow} ${grant.maxExecutionsPerWindow === 1 ? "trade" : "trades"} per ${durationLabel(grant.windowSeconds)}`;
  const endDateLabel = formatGrantEndDate(grant.expiry);
  const endDayOnly = formatUtcDay(grant.expiry);

  let termLabel = `Ends ${endDayOnly}`;
  if (nowSeconds !== undefined && grant.expiry > nowSeconds) {
    const remainingSec = Number(grant.expiry - nowSeconds);
    if (remainingSec >= 86_400) {
      const days = Math.max(1, Math.round(remainingSec / 86_400));
      termLabel = `${days} ${days === 1 ? "day" : "days"} · ends ${endDayOnly}`;
    } else {
      const hours = Math.max(1, Math.round(remainingSec / 3_600));
      termLabel = `${hours} ${hours === 1 ? "hour" : "hours"} · ends ${formatUtcClock(grant.expiry)}`;
    }
  }

  const howItEnds = `Stops when ${totalBudgetLabel} is spent, your vault cash runs out, or ${endDayOnly} passes. Your tokens stay in your vault until you withdraw.`;

  return {
    pairLabel,
    inSym,
    outSym,
    maxPerTradeLabel,
    totalBudgetLabel,
    rateLabel,
    endDateLabel,
    endDayOnly,
    termLabel,
    howItEnds,
    adapterName: assets?.adapter.name ?? shortAddress(grant.adapter),
  };
}

export function formatProposalKindLabel(kind: ProposalKind): string {
  switch (kind) {
    case "permit.grant":
      return "New trading limits";
    case "permit.change":
      return "Update limits";
    case "permit.revoke":
      return "Stop trading";
  }
}

export function formatProposalHeadline(
  payload: ProposalPayload,
  assets?: ByoAssetSummary,
): string {
  if (payload.kind === "permit.revoke") {
    return payload.grantIds.length === 1
      ? "Stop your own agent from trading on this permission"
      : `Stop your own agent across ${payload.grantIds.length} active permissions`;
  }
  const details = formatByoGrantDetails(payload.grant, assets);
  if (payload.kind === "permit.change") {
    return `Change ${details.pairLabel} limits to ${details.maxPerTradeLabel} per trade and ${details.totalBudgetLabel} total`;
  }
  return `Let your own agent spend up to ${details.totalBudgetLabel} trading ${details.pairLabel}`;
}

/** Looks up reviewed token and adapter metadata from the pinned manifest for a BYO proposal payload. */
export function resolveAssetsForPayload(chainId: number, payload: ProposalPayload): ByoAssetSummary | undefined {
  if (payload.kind === "permit.revoke") return undefined;
  const deployment = pinnedDeployment(chainId);
  if (!deployment) return undefined;
  const entries = Object.entries(deployment.tokens);
  const input = entries.find(([, token]) => same(token.address, payload.grant.tokenIn));
  const output = entries.find(([, token]) => same(token.address, payload.grant.tokenOut));
  const adapter = deployment.adapters.find((item) => same(item.address, payload.grant.adapter));
  if (!input || !output || !adapter) return undefined;
  return {
    input: { symbol: input[0], decimals: input[1].decimals },
    output: { symbol: output[0], decimals: output[1].decimals },
    adapter: { name: adapter.name, address: adapter.address },
  };
}

export interface IndexedProposalPreview {
  headline: string;
  kindLabel: string;
  reason: RenderedProposalReason | null;
  pairLabel?: string;
  maxPerTradeLabel?: string;
  totalBudgetLabel?: string;
  rateLabel?: string;
  payloadValid: boolean;
}

/**
 * Produces an advisory typed summary for one indexer-listed proposal without rendering free prose.
 * Opening the item still runs full browser signature verification and live on-chain vault checks.
 */
export function summarizeIndexedProposal(
  item: ProposalsPageProposal,
  chainId: number,
): IndexedProposalPreview {
  if (item.kind === ADAPTER_ENABLE_KIND) {
    try {
      const decoded = decodePayloadBytes(item.request.payloadBase64);
      if (typeof decoded === "string") throw new Error(decoded);
      const payload = parseAdapterEnablePayload(decoded, chainId);
      return { headline: adapterHeadline(payload.purpose), kindLabel: ADAPTER_KIND_LABEL, reason: null, payloadValid: true };
    } catch {
      return { headline: ADAPTER_KIND_LABEL, kindLabel: ADAPTER_KIND_LABEL, reason: null, payloadValid: false };
    }
  }
  const kindLabel = formatProposalKindLabel(item.kind);
  try {
    const decoded = decodePayloadBytes(item.request.payloadBase64);
    if (typeof decoded === "string") {
      return { headline: kindLabel, kindLabel, reason: null, payloadValid: false };
    }
    const payload = parseProposalPayload(decoded, item.kind);
    const assets = resolveAssetsForPayload(chainId, payload);
    const headline = formatProposalHeadline(payload, assets);
    const reason = renderProposalReasonView(payload.reason);
    if (payload.kind === "permit.revoke") {
      return { headline, kindLabel, reason, payloadValid: true };
    }
    const details = formatByoGrantDetails(payload.grant, assets);
    return {
      headline,
      kindLabel,
      reason,
      pairLabel: details.pairLabel,
      maxPerTradeLabel: details.maxPerTradeLabel,
      totalBudgetLabel: details.totalBudgetLabel,
      rateLabel: details.rateLabel,
      payloadValid: true,
    };
  } catch {
    return { headline: kindLabel, kindLabel, reason: null, payloadValid: false };
  }
}

export interface RenderedProposalReason {
  text: string;
  isCustomCode: boolean;
  code: string;
  fields: readonly { key: string; formatted: string }[];
}

/** Renders a typed ProposalReason strictly through schemas/reports/catalog.json. Never accepts free prose. */
export function renderProposalReasonView(reason: ProposalReason | undefined): RenderedProposalReason | null {
  if (!reason) return null;
  const typedFields: ReportField[] = reason.fields.map((field) => ({
    key: field.key,
    kind: field.kind,
    value: field.value,
    decimals: field.decimals,
    symbol: field.symbol,
  }));
  const text = renderCatalogReason({ code: reason.code, fields: typedFields }, "byo");
  return {
    text,
    isCustomCode: reason.code.startsWith("x-"),
    code: reason.code,
    fields: typedFields.map((field) => ({
      key: field.key,
      formatted: formatCatalogField(field),
    })),
  };
}

export function draftFromGrant(grant: GrantFields, inputDecimals: number, nowSeconds: bigint): TightenDraft {
  const cap = formatUnits(grant.maxAmountPerTrade, inputDecimals).replace(/(\.\d*?[1-9])0+$|\.0+$/, "$1");
  const budget = formatUnits(grant.totalBudget, inputDecimals).replace(/(\.\d*?[1-9])0+$|\.0+$/, "$1");
  const windowHours = String(Math.max(1, Math.ceil(grant.windowSeconds / 3_600)));
  const remainingHours = grant.expiry > nowSeconds ? Math.max(1, Math.floor(Number(grant.expiry - nowSeconds) / 3_600)) : 1;
  return {
    maxAmountPerTrade: cap,
    totalBudget: budget,
    maxExecutionsPerWindow: String(grant.maxExecutionsPerWindow),
    windowHours,
    expiryHoursFromNow: String(remainingHours),
    expiryUnix: grant.expiry.toString(),
  };
}

export interface TightenValidation {
  ok: boolean;
  changed: boolean;
  limits?: GrantTightening;
  errors: Partial<Record<keyof TightenDraft, string>>;
}

/**
 * Validates owner tightening inputs strictly downward against the agent's proposed grant:
 * - maxAmountPerTrade: 0 < value <= proposed
 * - totalBudget: maxAmountPerTrade <= value <= proposed
 * - maxExecutionsPerWindow: 1 <= integer <= proposed
 * - windowSeconds: proposed <= value <= uint32 max (longer window = stricter rate)
 * - expiry: now < value <= proposed
 */
export function validateTightenDraft(
  proposed: GrantFields,
  draft: TightenDraft,
  inputDecimals: number,
  nowSeconds: bigint,
): TightenValidation {
  const errors: Partial<Record<keyof TightenDraft, string>> = {};

  const cap = parseAmount(draft.maxAmountPerTrade, inputDecimals);
  if (cap === undefined || cap <= 0n) {
    errors.maxAmountPerTrade = "Enter an amount above zero.";
  } else if (cap > proposed.maxAmountPerTrade) {
    errors.maxAmountPerTrade = "You can only lower the per-trade cap, not raise it.";
  }

  const budget = parseAmount(draft.totalBudget, inputDecimals);
  if (budget === undefined || budget <= 0n) {
    errors.totalBudget = "Enter a budget above zero.";
  } else if (budget > proposed.totalBudget) {
    errors.totalBudget = "You can only lower the total budget, not raise it.";
  } else if (cap !== undefined && budget < cap) {
    errors.totalBudget = "Total budget must be at least the per-trade cap.";
  }

  const maxExec = Number(draft.maxExecutionsPerWindow.trim());
  if (!Number.isInteger(maxExec) || maxExec < 1) {
    errors.maxExecutionsPerWindow = "Enter a whole number of at least 1.";
  } else if (maxExec > proposed.maxExecutionsPerWindow) {
    errors.maxExecutionsPerWindow = "You can only lower trades per window, not raise it.";
  }

  const hoursNum = Number(draft.windowHours.trim());
  const windowSeconds = Number.isFinite(hoursNum) ? Math.round(hoursNum * 3_600) : NaN;
  if (!Number.isInteger(windowSeconds) || windowSeconds <= 0 || windowSeconds > 0xffffffff) {
    errors.windowHours = "Enter a valid window length in hours.";
  } else if (windowSeconds < proposed.windowSeconds) {
    errors.windowHours = "You can only lengthen the rate-limit window, not shorten it.";
  }

  let expiry: bigint | undefined;
  const rawUnix = draft.expiryUnix.trim();
  if (/^\d+$/.test(rawUnix)) {
    expiry = BigInt(rawUnix);
    if (expiry <= nowSeconds) {
      errors.expiryUnix = "End time must be in the future.";
    } else if (expiry > proposed.expiry) {
      errors.expiryUnix = "You can only move the end date earlier, not later.";
    }
  } else {
    errors.expiryUnix = "Choose a valid end time.";
  }

  if (Object.keys(errors).length > 0 || cap === undefined || budget === undefined || expiry === undefined) {
    return { ok: false, changed: false, errors };
  }

  const limits: GrantTightening = {};
  if (cap < proposed.maxAmountPerTrade) limits.maxAmountPerTrade = cap;
  if (budget < proposed.totalBudget) limits.totalBudget = budget;
  if (maxExec < proposed.maxExecutionsPerWindow) limits.maxExecutionsPerWindow = maxExec;
  if (windowSeconds > proposed.windowSeconds) limits.windowSeconds = windowSeconds;
  if (expiry < proposed.expiry) limits.expiry = expiry;

  const changed = Object.keys(limits).length > 0;
  return { ok: true, changed, limits: changed ? limits : undefined, errors: {} };
}

export function isWalletRejectionError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /user rejected|user denied|rejected the request|action_rejected|4001/i.test(message);
}

/** LocalStorage key for dismissed BYO requests (no off-chain owner signature required in v1). */
export function dismissedStorageKey(chainId: number, vault: string | undefined): string {
  return `frogfarm:byo:dismissed:${chainId}:${vault?.toLowerCase() ?? "any"}`;
}

export function proposalDismissId(proposal: {
  vault: Address;
  operator: Address;
  nonce: bigint;
  kind: string;
}): string {
  return `${proposal.vault.toLowerCase()}:${proposal.operator.toLowerCase()}:${proposal.nonce.toString()}:${proposal.kind}`;
}

export function parseDismissedIds(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

export interface ManifestChainStatus {
  chainId: number;
  name: string;
  statusLabel: string;
  statusKind: StatusKind;
  note: string;
}

export function readManifestNetworks(signed: boolean = BYO_RELEASE_SIGNED): ManifestChainStatus[] {
  const chains = Object.values(manifest.chains);
  const order = [296, 84532, 8453, 295];
  const sorted = [...chains].sort((a, b) => order.indexOf(a.chainId) - order.indexOf(b.chainId));
  return sorted.map((entry) => {
    const displayName = getChainConfig(entry.chainId)?.name ?? entry.name;
    if (entry.status === "live") {
      return signed
        ? {
            chainId: entry.chainId,
            name: displayName,
            statusLabel: "Live now",
            statusKind: "success",
            note: "Pairing, trading, and signed check-ins active on testnet.",
          }
        : {
            chainId: entry.chainId,
            name: displayName,
            statusLabel: "Practice live",
            statusKind: "info",
            note: "Pairing and practice live on testnet. Live trading opens with the signed release.",
          };
    }
    if (entry.status === "live-limited") {
      return {
        chainId: entry.chainId,
        name: displayName,
        statusLabel: "Limited pools",
        statusKind: "warning",
        note: "Pairing works; testnet pools often diverge from Chainlink feeds.",
      };
    }
    return {
      chainId: entry.chainId,
      name: displayName,
      statusLabel: "Not deployed yet",
      statusKind: "neutral",
      note: "Mainnet vaults await audit and release sign-off.",
    };
  });
}

export interface ByoBuildPlatform {
  os: "darwin" | "linux" | "windows";
  arch: "arm64" | "amd64";
}

/**
 * Formats the manifest's reproducible `go build` command without literal `<os>`/`<arch>` placeholders.
 * Defaults to the native build command from `references/install.md` (Go targets the current machine),
 * or substitutes explicit `GOOS`/`GOARCH` when a platform is provided.
 */
export function formatByoBuildCommand(
  buildTemplate = manifest.binary.source.build,
  platform?: ByoBuildPlatform,
): string {
  if (platform) {
    return buildTemplate.replace("<os>", platform.os).replace("<arch>", platform.arch);
  }
  return buildTemplate.replace(/\s*GOOS=<os>\s+GOARCH=<arch>\s*/g, " ").replace(/\s+/g, " ").trim();
}

/** Release key fingerprint from the served manifest, or null unless the release is signed. */
function readReleaseKeyFingerprint(): string | null {
  if (!BYO_RELEASE_SIGNED) return null;
  const releaseKey = (manifest as { releaseKey?: { fingerprint?: unknown } | null }).releaseKey;
  const fingerprint = typeof releaseKey?.fingerprint === "string" ? releaseKey.fingerprint.trim() : "";
  return fingerprint.length > 0 ? fingerprint : null;
}

export function readManifestMeta() {
  return {
    releaseKeyFingerprint: readReleaseKeyFingerprint(),
    releaseVersion: manifest.releaseVersion,
    binaryName: manifest.binary.name,
    buildCommand: formatByoBuildCommand(manifest.binary.source.build),
    goToolchain: manifest.binary.source.goToolchain,
    skillBasePath: manifest.skill.basePath,
    skillSha256: manifest.skill.files["SKILL.md"],
    agentsSha256: manifest.skill.files["AGENTS.md"],
    signatureStatus: manifest.signatureStatus,
    isSignedRelease: BYO_RELEASE_SIGNED,
    repositoryUrl: REPO_URL,
  };
}

/** OpenCode invocations documented in examples/byo-agents/README.md (Quickstart: OpenCode). */
export const OPENCODE_START_COMMAND = "opencode --standalone";
export const OPENCODE_HEADLESS_COMMAND = 'opencode run --standalone "Run one tick."';

export function buildByoSetupSnippets(vault?: string, platform?: ByoBuildPlatform, chainId = 296) {
  const vaultArg = vault ?? "0xVAULT";
  const chainArg = String(chainId);
  const buildCommand = formatByoBuildCommand(manifest.binary.source.build, platform);
  const buildLine = /^GOTOOLCHAIN=/.test(buildCommand)
    ? `cd backend && ${buildCommand}`
    : `cd backend && GOTOOLCHAIN=${manifest.binary.source.goToolchain} ${buildCommand}`;
  const opencodeJson = JSON.stringify(
    {
      mcp: {
        frogfarm: {
          type: "local",
          command: [`/abs/path/${manifest.binary.name}`, "mcp", "--chain", chainArg, "--vault", vaultArg, "--practice"],
          enabled: true,
        },
      },
    },
    null,
    2,
  );

  const claudeMcp = JSON.stringify(
    {
      mcpServers: {
        frogfarm: {
          command: `/abs/path/${manifest.binary.name}`,
          args: ["mcp", "--chain", chainArg, "--vault", vaultArg, "--practice"],
        },
      },
    },
    null,
    2,
  );

  const codexToml = [
    "[mcp_servers.frogfarm]",
    `command = "/abs/path/${manifest.binary.name}"`,
    `args = ["mcp", "--chain", "${chainArg}", "--vault", "${vaultArg}", "--practice"]`,
  ].join("\n");

  const manualCli = [
    `# Build ${manifest.binary.name} v${manifest.releaseVersion} from source`,
    buildLine,
    `# Check balances, prices, and live permissions`,
    `./${manifest.binary.name} status --chain ${chainArg} --vault ${vaultArg}`,
    `# List exact input schemas for all 11 tools`,
    `./${manifest.binary.name} tools`,
    `# Build a pairing or permission link`,
    `./${manifest.binary.name} call propose_permission '{"...": "..."}' --chain ${chainArg} --vault ${vaultArg}`,
  ].join("\n");

  return { opencodeJson, claudeMcp, codexToml, manualCli };
}

/** Confirmation state bound to a specific verified link/revision key so it resets immediately on link swap. */
export interface ScopedState<T> {
  key: string;
  value: T;
}

export function resolveScopedValue<T>(record: ScopedState<T>, activeKey: string, fallback: T): T {
  return record.key === activeKey ? record.value : fallback;
}

export interface PreparedByoTx {
  chainId: number;
  account: Address;
  to: Address;
  data: Hex;
  value: 0n;
}

export function sameGrantFields(a?: GrantFields, b?: GrantFields): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return (
    a.adapter.toLowerCase() === b.adapter.toLowerCase() &&
    a.tokenIn.toLowerCase() === b.tokenIn.toLowerCase() &&
    a.tokenOut.toLowerCase() === b.tokenOut.toLowerCase() &&
    a.maxAmountPerTrade === b.maxAmountPerTrade &&
    a.totalBudget === b.totalBudget &&
    a.expiry === b.expiry &&
    a.maxExecutionsPerWindow === b.maxExecutionsPerWindow &&
    a.windowSeconds === b.windowSeconds &&
    a.routeHashes.length === b.routeHashes.length &&
    a.routeHashes.every((hash, i) => hash.toLowerCase() === b.routeHashes[i]?.toLowerCase())
  );
}

export function samePreparedTx(a: PreparedByoTx, b: PreparedByoTx): boolean {
  return (
    a.chainId === b.chainId &&
    a.account.toLowerCase() === b.account.toLowerCase() &&
    a.to.toLowerCase() === b.to.toLowerCase() &&
    a.data.toLowerCase() === b.data.toLowerCase() &&
    a.value === b.value
  );
}

export type ProposalReviewResult = Awaited<ReturnType<typeof reviewProposalFragment>>;
export type PairingReviewResult = Awaited<ReturnType<typeof reviewPairingFragment>>;

export type PreSignProposalCheck =
  | { outcome: "blocked"; code: BlockCode }
  | {
      outcome: "changed";
      notice: string;
      fresh: Exclude<ProposalReviewResult, { risk: "Blocked" }>;
    }
  | {
      outcome: "unchanged";
      transaction: PreparedByoTx;
    };

/**
 * Compare the proposal review the owner confirmed against a fresh pre-sign re-review.
 * If stateChanged, risk, effective grant, digest, or built transaction differs, stop and require confirmation again.
 */
export function checkPreSignProposalDrift(
  current: {
    digest: string;
    stateChanged: boolean;
    risk: Risk;
    effectiveGrant?: GrantFields;
    transaction: PreparedByoTx;
  },
  fresh: ProposalReviewResult,
): PreSignProposalCheck {
  if (fresh.risk === "Blocked") {
    return { outcome: "blocked", code: fresh.code };
  }

  const digestChanged = fresh.verified.digest.toLowerCase() !== current.digest.toLowerCase();
  const stateChangedChanged = fresh.stateChanged !== current.stateChanged;
  const riskChanged = fresh.risk !== current.risk;
  const grantChanged = !sameGrantFields(fresh.grant, current.effectiveGrant);
  const txChanged = !samePreparedTx(fresh.transaction, current.transaction);

  if (digestChanged || stateChangedChanged || riskChanged || grantChanged || txChanged) {
    const notice =
      stateChangedChanged && fresh.stateChanged
        ? "The vault changed since you reviewed this request. Check the updated details and confirm again before your wallet opens."
        : riskChanged
          ? "The risk level changed before signing. Check the updated details and confirm again before your wallet opens."
          : grantChanged || txChanged
            ? "The effective limits or transaction changed before signing. Check the updated details and confirm again before your wallet opens."
            : "This request changed before signing. Review the updated details and confirm again before your wallet opens.";
    return { outcome: "changed", notice, fresh };
  }

  return { outcome: "unchanged", transaction: fresh.transaction };
}

export type PreSignPairingCheck =
  | { outcome: "blocked"; code: BlockCode }
  | { outcome: "replace-changed"; activeGrantIds: readonly bigint[] }
  | {
      outcome: "changed";
      notice: string;
      fresh: Extract<PairingReviewResult, { transaction: PreparedByoTx }>;
    }
  | {
      outcome: "unchanged";
      transaction: PreparedByoTx;
    };

/**
 * Compare the pairing review the owner confirmed against a fresh pre-sign re-review.
 * If active grants to replace, risk, effective grant, digest, or built transaction differs, stop and require confirmation again.
 */
export function checkPreSignPairingDrift(
  current: {
    digest: string;
    risk: Risk;
    effectiveGrant: GrantFields;
    transaction: PreparedByoTx;
  },
  fresh: PairingReviewResult,
): PreSignPairingCheck {
  if (fresh.risk === "Blocked") {
    if (fresh.code === "replace-required" && fresh.activeGrantIds) {
      return { outcome: "replace-changed", activeGrantIds: fresh.activeGrantIds };
    }
    return { outcome: "blocked", code: fresh.code };
  }
  if (!fresh.transaction || !fresh.grant) {
    return { outcome: "blocked", code: "payload-invalid" };
  }

  const digestChanged = fresh.pairing.digest.toLowerCase() !== current.digest.toLowerCase();
  const riskChanged = fresh.risk !== current.risk;
  const grantChanged = !sameGrantFields(fresh.grant, current.effectiveGrant);
  const txChanged = !samePreparedTx(fresh.transaction, current.transaction);

  if (digestChanged || riskChanged || grantChanged || txChanged) {
    return {
      outcome: "changed",
      notice:
        "Vault state or pairing details changed before signing. Check the 4-word code and updated details, then confirm again before your wallet opens.",
      fresh,
    };
  }

  return { outcome: "unchanged", transaction: fresh.transaction };
}

/** Format on-chain permission IDs into plain English without hash jargon. */
export function formatPermissionIds(ids: readonly bigint[]): string {
  const list = ids.map((id) => id.toString());
  if (list.length === 0) return "current permissions";
  if (list.length === 1) return `permission ${list[0]}`;
  if (list.length === 2) return `permissions ${list[0]} and ${list[1]}`;
  return `permissions ${list.slice(0, -1).join(", ")}, and ${list[list.length - 1]}`;
}

/** Plain sentence naming both the active plan and exact permissions replaced in the same transaction. */
export function formatReplacedPlanSentence(
  activePlanLabel: string | undefined,
  replacingGrantIds: readonly bigint[],
): string {
  const permText = formatPermissionIds(replacingGrantIds);
  const trimmed = activePlanLabel?.trim();
  if (!trimmed || trimmed.toLowerCase() === "your current plan") {
    return `Ends your current plan: ${permText}`;
  }
  if (trimmed.toLowerCase() === "your current agent") {
    return `Ends your current agent plan: ${permText}`;
  }
  return `Ends your current ${trimmed} plan: ${permText}`;
}

export interface NativeCurrencySpec {
  symbol: string;
  decimals: number;
}

/** Threshold below which an agent operator wallet should be shown a gas top-up suggestion. */
export function lowOperatorGasThreshold(currency: NativeCurrencySpec): bigint {
  return currency.symbol === "HBAR"
    ? parseUnits("1", currency.decimals)
    : parseUnits("0.002", currency.decimals);
}

/** Format a native gas balance concisely for UI display (e.g. "0 HBAR", "2 HBAR", "0.25 HBAR"). */
export function formatNativeBalance(balanceWei: bigint, currency: NativeCurrencySpec): string {
  if (balanceWei <= 0n) return `0 ${currency.symbol}`;
  const raw = formatUnits(balanceWei, currency.decimals);
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) return `< 0.0001 ${currency.symbol}`;
  if (num < 0.0001) return `< 0.0001 ${currency.symbol}`;
  const decimals = num < 1 ? 4 : 3;
  const fixed = num.toFixed(decimals).replace(/0+$/, "").replace(/\.$/, "");
  return `${fixed} ${currency.symbol}`;
}

export interface OperatorGasBalanceStatus {
  status: "unknown" | "low" | "funded";
  balanceLabel?: string;
  thresholdLabel: string;
}

/** Classify whether an agent operator wallet already holds enough gas or needs a low-gas top-up suggestion. */
export function describeOperatorGasBalance(
  balanceWei: bigint | undefined,
  currency: NativeCurrencySpec,
): OperatorGasBalanceStatus {
  const threshold = lowOperatorGasThreshold(currency);
  const thresholdLabel = formatNativeBalance(threshold, currency);
  if (balanceWei === undefined) {
    return { status: "unknown", thresholdLabel };
  }
  const balanceLabel = formatNativeBalance(balanceWei, currency);
  return {
    status: balanceWei < threshold ? "low" : "funded",
    balanceLabel,
    thresholdLabel,
  };
}

export const PAIR_FRAGMENT_SESSION_KEY = "frogfarm:byo-pair-fragment";
export const INBOX_FRAGMENT_SESSION_KEY = "frogfarm:byo-inbox-fragment";

type SessionStorageLike = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/** Persist a BYO link fragment in sessionStorage so connecting or switching pages never loses it. */
export function saveByoFragment(
  storageKey: string,
  fragment: string,
  storage?: Pick<SessionStorageLike, "setItem">,
): void {
  if (!fragment.startsWith("#") || fragment.length <= 1) return;
  try {
    storage?.setItem(storageKey, fragment);
  } catch {
    // sessionStorage may be unavailable in restricted contexts.
  }
}

/** Clear a persisted BYO link fragment from sessionStorage after signing or explicit reset. */
export function clearByoFragment(
  storageKey: string,
  storage?: Pick<SessionStorageLike, "removeItem">,
): void {
  try {
    storage?.removeItem(storageKey);
  } catch {
    // Ignore storage errors.
  }
}

/**
 * Resolve the initial BYO fragment from location.hash, falling back to sessionStorage
 * when location.hash is empty (for example after returning from a separate connect screen).
 */
export function readInitialByoFragment(
  storageKey: string,
  locationHash: string,
  storage?: Pick<SessionStorageLike, "getItem" | "setItem">,
): string {
  if (locationHash.startsWith("#") && locationHash.length > 1) {
    saveByoFragment(storageKey, locationHash, storage);
    return locationHash;
  }
  try {
    const stored = storage?.getItem(storageKey) ?? "";
    if (stored.startsWith("#") && stored.length > 1) return stored;
  } catch {
    // Ignore storage errors.
  }
  return "";
}
