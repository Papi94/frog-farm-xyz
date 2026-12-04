import { formatUnits, getAddress, isAddress, zeroAddress, type Address, type Hex } from "viem";
import type { ChainConfig } from "@/config/chains";
import { formatDuration } from "./format";

/**
 * Typed client for the Frog Farm testnet drip API (`backend/cmd/drip`, PR #70).
 * Live on Hedera testnet at `https://drip-hedera.frogfarm.xyz`.
 * Sends HBAR + demo tokens directly with no wallet signature, gated by Cloudflare Turnstile.
 */

export const BASE_SEPOLIA_GAS_FAUCET_URL = "https://portal.cdp.coinbase.com/products/faucet";

/** Vault creation on Hedera testnet uses ~5 HBAR; suggest funding below 6 HBAR. */
export const HEDERA_MIN_VAULT_CREATE_HBAR = 6n;

const TX_HASH_RE = /^0x[0-9a-fA-F]{64}$/;
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_-]{8,128}$/;
const ASSET_SYMBOL_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,15}$/;
const DAY_SECONDS = 86_400n;
const MAX_ITEMS = 12;
const MAX_TEXT_LEN = 240;
const UTC_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

export interface DripConfig {
  url: string;
  turnstileSiteKey?: string;
}

export interface DripAmount {
  asset: string;
  /** Human-readable decimal amount string from the drip API, e.g. "20", "1000", "0.01". */
  amount: string;
  rawAmount?: string;
  decimals?: number;
  /** ERC-20 token contract address (`contract` in PR #70); omitted for native HBAR. */
  contract?: Address;
}

export type DripTransferStatus = "planned" | "sent" | "confirmed" | "reverted" | "failed" | "unknown";

export interface DripSignedTx {
  txHash: Hex;
  /** Validated `https://hashscan.io/...` transaction URL from the drip service. */
  hashscanUrl?: string;
}

export interface DripTransfer {
  asset: string;
  amount: string;
  rawAmount?: string;
  decimals?: number;
  contract?: Address;
  status: DripTransferStatus;
  txHash?: Hex;
  /** Validated `https://hashscan.io/...` transaction URL from the drip service. */
  hashscanUrl?: string;
  /**
   * Every distinct transaction ever signed for this transfer, oldest first.
   * Present when there were multiple signatures or the transfer is `unknown` (any of them may have paid).
   */
  signed?: readonly DripSignedTx[];
  error?: string;
}

export type DripRecordStatus = "pending" | "confirmed" | "partial" | "unknown" | "reverted" | "failed";

export interface DripRecord {
  id?: string;
  status: DripRecordStatus;
  address?: Address;
  newAccount?: boolean;
  createdAt?: bigint;
  nextEligibleAt?: bigint;
  transfers: readonly DripTransfer[];
}

export interface DripStatus {
  enabled: boolean;
  /** Present when `enabled` is false: disabled, paused, low-balance, pool-empty, chain-unavailable. */
  reason?: string;
  chainId?: number;
  cooldownSeconds: bigint;
  amounts: readonly DripAmount[];
  turnstileSiteKey?: string;
  /** Present when queried with `?address=`. */
  address?: Address;
  eligible?: boolean;
  /** address-cooldown, ip-cooldown, cap-reached, refused-address, contract-address, or a disabled reason. */
  eligibleReason?: string;
  nextEligibleAt?: bigint;
  lastDrip?: DripRecord;
}

export type DripPostResult =
  | {
      ok: true;
      httpStatus: 200 | 202;
      idempotentReplay: boolean;
      drip: DripRecord;
    }
  | {
      ok: false;
      httpStatus: number;
      error: string;
      message: string;
      retryAfterSeconds?: number;
      nextEligibleAt?: bigint;
      drip?: DripRecord;
    };

export interface DripRequestInput {
  address: Address | string;
  turnstileToken: string;
  idempotencyKey?: string;
}

export type RecipientAddressResult =
  | { valid: true; address: Address }
  | { valid: false; empty: true }
  | { valid: false; empty: false; error: string };

/**
 * Checksum-tolerant client-side validation for a typed or pasted EVM wallet address.
 * Accepts any `0x` + 40 hex character address regardless of casing and normalizes it to EIP-55 checksum.
 * The drip server remains the authority.
 */
export function parseRecipientAddress(raw: string): RecipientAddressResult {
  const trimmed = raw.trim();
  if (!trimmed) return { valid: false, empty: true };
  if (!/^0x[0-9a-fA-F]{40}$/.test(trimmed)) {
    return { valid: false, empty: false, error: "Enter a valid 0x wallet address, 42 characters." };
  }
  const normalized = getAddress(trimmed.toLowerCase());
  if (normalized === zeroAddress) {
    return { valid: false, empty: false, error: "Enter a non-zero 0x wallet address." };
  }
  return { valid: true, address: normalized };
}

/** Generates a per-click idempotency key matching the API's `[A-Za-z0-9_-]{8,128}` rule. */
export function generateIdempotencyKey(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return globalThis.crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (typeof globalThis.crypto?.getRandomValues === "function") {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `drip_${hex}`;
}

/** Returns the chain's drip API config only on testnets where a drip URL is configured. Never on mainnets. */
export function dripConfig(config: ChainConfig): DripConfig | undefined {
  return config.testnet && config.drip?.url ? config.drip : undefined;
}

/**
 * True when a Hedera testnet wallet has less than 6 HBAR (vault creation costs about 5 HBAR)
 * and the drip API is configured for that chain.
 */
export function needsVaultCreationFunds(config: ChainConfig, nativeBalance: bigint | undefined): boolean {
  if (!dripConfig(config) || config.nativeSymbol !== "HBAR" || nativeBalance === undefined) return false;
  const threshold = HEDERA_MIN_VAULT_CREATE_HBAR * 10n ** BigInt(config.chain.nativeCurrency.decimals);
  return nativeBalance < threshold;
}

/** Formats a native currency balance (wei / weibar) into a compact display string like `0.42 HBAR`. */
export function formatNativeBalance(balance: bigint, config: ChainConfig): string {
  const raw = formatUnits(balance, config.chain.nativeCurrency.decimals);
  const [whole, frac = ""] = raw.split(".");
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const trimmedFrac = frac.slice(0, whole === "0" ? 4 : 2).replace(/0+$/, "");
  return trimmedFrac ? `${grouped}.${trimmedFrac} ${config.nativeSymbol}` : `${grouped} ${config.nativeSymbol}`;
}

/** Formats unix seconds into a plain UTC time string without parentheses or dashes. */
export function formatDripTime(unixSeconds: bigint): string {
  const ms = Number(unixSeconds) * 1000;
  if (!Number.isFinite(ms)) return "later";
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return "later";
  const month = UTC_MONTHS[d.getUTCMonth()];
  const day = d.getUTCDate();
  const year = d.getUTCFullYear();
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mm = String(d.getUTCMinutes()).padStart(2, "0");
  return `${month} ${day}, ${year} · ${hh}:${mm} UTC`;
}

/** Short plain catalog-style copy for every error and eligibility reason code from `backend/cmd/drip`. */
export function dripErrorMessage(
  code: string | undefined,
  opts?: { nextEligibleAt?: bigint; retryAfterSeconds?: number; fallback?: string },
): string {
  const nextTime = opts?.nextEligibleAt ? formatDripTime(opts.nextEligibleAt) : undefined;
  const retryDuration =
    opts?.retryAfterSeconds && opts.retryAfterSeconds > 0
      ? formatDuration(BigInt(Math.ceil(opts.retryAfterSeconds)))
      : undefined;

  switch (code) {
    case "bad-request":
      return "That request could not be read. Refresh and try again.";
    case "invalid-address":
      return "Enter a valid 0x wallet address.";
    case "turnstile-failed":
      return "Verification check failed or expired. Complete the check and try again.";
    case "refused-address":
      return "This address is reserved and cannot receive test funds. Try another wallet.";
    case "contract-address":
      return "Smart contract addresses cannot receive test funds. Enter a personal wallet address.";
    case "cors-not-allowed":
      return "This page origin is not allowed to reach the test funds drip.";
    case "not-found":
    case "method-not-allowed":
      return "The test funds endpoint was not found. Try again later.";
    case "idempotency-mismatch":
      return "That request key belonged to another address. Try sending again.";
    case "address-cooldown":
      return nextTime
        ? `This address already received test funds. Come back after ${nextTime}.`
        : retryDuration
          ? `This address already received test funds. Try again in ${retryDuration}.`
          : "This address already received test funds recently. Try again later.";
    case "ip-cooldown":
      return nextTime
        ? `This network connection already received test funds. Come back after ${nextTime}.`
        : retryDuration
          ? `This network connection already received test funds. Try again in ${retryDuration}.`
          : "This network connection already received test funds recently. Try again later.";
    case "cap-reached":
      return nextTime
        ? `The test funds drip reached its limit for now. Come back after ${nextTime}.`
        : retryDuration
          ? `The test funds drip reached its limit for now. Try again in ${retryDuration}.`
          : "The test funds drip reached its hourly or daily limit. Try again later.";
    case "drip-failed":
      return "The transfers could not be sent and nothing was paid. You can try again.";
    case "drip-unknown":
      return nextTime
        ? `Your test funds may have arrived. Check the links below. This address is in cooldown until ${nextTime}.`
        : retryDuration
          ? `Your test funds may have arrived. Check the links below. Try again in ${retryDuration}.`
          : "Your test funds may have arrived. Check the links below. This address is now in cooldown.";
    case "drip-reverted":
      return nextTime
        ? `The transfers reverted on-chain and nothing was paid. Come back after ${nextTime}.`
        : retryDuration
          ? `The transfers reverted on-chain and nothing was paid. Try again in ${retryDuration}.`
          : "The transfers reverted on-chain and nothing was paid. This address is now in cooldown.";
    case "disabled":
      return "The test funds drip is turned off right now.";
    case "paused":
      return "The test funds drip is paused right now. Try again later.";
    case "low-balance":
      return "The test funds wallet is low on HBAR right now. Try again later.";
    case "pool-empty":
      return "The test token pool is empty right now. Try again later.";
    case "busy":
      return retryDuration
        ? `The test funds drip is busy right now. Try again in ${retryDuration}.`
        : "The test funds drip is busy right now. Wait a moment and try again.";
    case "chain-unavailable":
      return "Hedera testnet could not be reached right now. Try again in a moment.";
    case "gas-price-high":
    case "gas-too-high":
      return "Testnet network fees are too high right now. Try again soon.";
    case "turnstile-unavailable":
      return "The verification service could not be reached right now. Try again shortly.";
    case "unavailable":
      return "The test funds drip is temporarily unavailable. Try again later.";
    default:
      return opts?.fallback ?? "Could not send test funds right now. Try again.";
  }
}

/** True when retrying with the same idempotencyKey makes sense (nothing paid or transient server/network error). */
export function isRetryableDripError(code: string | undefined): boolean {
  return (
    code === "drip-failed" ||
    code === "busy" ||
    code === "chain-unavailable" ||
    code === "gas-price-high" ||
    code === "gas-too-high" ||
    code === "turnstile-unavailable" ||
    code === "unavailable"
  );
}

/** True when a status reason indicates the drip is globally paused, off, or out of funds. */
export function isDripServiceOff(code: string | undefined): boolean {
  return (
    code === "disabled" ||
    code === "paused" ||
    code === "low-balance" ||
    code === "pool-empty" ||
    code === "chain-unavailable"
  );
}

/** True when a reason indicates a cooldown or rate cap rather than a permanent refusal. */
export function isCooldownReason(code: string | undefined): boolean {
  return code === "address-cooldown" || code === "ip-cooldown" || code === "cap-reached";
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function cleanText(value: unknown, maxLen = MAX_TEXT_LEN): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, maxLen) : undefined;
}

function parseTimestampSeconds(value: unknown): bigint | undefined {
  if (typeof value === "bigint") return value >= 0n ? value : undefined;
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value < 0) return undefined;
    const secs = value > 1e12 ? Math.floor(value / 1000) : Math.floor(value);
    return BigInt(secs);
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    if (/^\d+$/.test(trimmed)) {
      const n = BigInt(trimmed);
      return n > 1_000_000_000_000n ? n / 1000n : n;
    }
    const parsedMs = Date.parse(trimmed);
    if (Number.isFinite(parsedMs) && parsedMs >= 0) {
      return BigInt(Math.floor(parsedMs / 1000));
    }
  }
  return undefined;
}

function parseDurationSeconds(value: unknown): bigint | undefined {
  if (typeof value === "bigint") return value > 0n ? value : undefined;
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return BigInt(Math.floor(value));
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    const n = BigInt(value.trim());
    return n > 0n ? n : undefined;
  }
  return undefined;
}

function parseRetryAfterSeconds(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return Math.ceil(value);
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    const n = Number(value.trim());
    return Number.isFinite(n) && n > 0 ? n : undefined;
  }
  return undefined;
}

function parseHashscanUrl(value: unknown): string | undefined {
  const text = cleanText(value, 300);
  if (!text) return undefined;
  try {
    const parsed = new URL(text);
    const host = parsed.hostname.toLowerCase();
    if (parsed.protocol === "https:" && (host === "hashscan.io" || host.endsWith(".hashscan.io"))) {
      return parsed.href;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function parseDecimalAmount(raw: unknown, decimals?: number): string | undefined {
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw < 0) return undefined;
    return String(raw);
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) return trimmed;
  }
  if (typeof raw === "bigint" && raw >= 0n && decimals !== undefined) {
    return formatUnits(raw, decimals);
  }
  return undefined;
}

function parseAmountItem(raw: unknown): DripAmount | undefined {
  const rec = asRecord(raw);
  if (!rec) return undefined;
  const assetRaw = cleanText(rec.asset ?? rec.symbol, 24);
  if (!assetRaw || !ASSET_SYMBOL_RE.test(assetRaw)) return undefined;
  const asset = assetRaw;
  const decimals =
    typeof rec.decimals === "number" && Number.isInteger(rec.decimals) && rec.decimals >= 0 && rec.decimals <= 36
      ? rec.decimals
      : undefined;
  const rawAmount = typeof rec.rawAmount === "string" && /^\d+$/.test(rec.rawAmount.trim()) ? rec.rawAmount.trim() : undefined;
  let amount = parseDecimalAmount(rec.amount);
  if (!amount && rawAmount && decimals !== undefined) {
    amount = formatUnits(BigInt(rawAmount), decimals);
  }
  if (!amount) return undefined;
  const contractRaw = cleanText(rec.contract ?? rec.token ?? rec.address, 64);
  const contract = contractRaw && isAddress(contractRaw, { strict: false }) ? getAddress(contractRaw.toLowerCase()) : undefined;
  return { asset, amount, rawAmount, decimals, contract };
}

function parseSignedTxList(raw: unknown): readonly DripSignedTx[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const seen = new Set<string>();
  const list: DripSignedTx[] = [];
  for (const item of raw.slice(0, MAX_ITEMS)) {
    const rec = asRecord(item);
    if (!rec) continue;
    const txCandidate = cleanText(rec.txHash ?? rec.tx_hash ?? rec.hash, 80);
    if (!txCandidate || !TX_HASH_RE.test(txCandidate)) continue;
    const key = txCandidate.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    list.push({
      txHash: txCandidate as Hex,
      hashscanUrl: parseHashscanUrl(rec.hashscanUrl),
    });
  }
  return list.length > 0 ? list : undefined;
}

function parseTransferItem(raw: unknown): DripTransfer | undefined {
  const rec = asRecord(raw);
  if (!rec) return undefined;
  const parsedAmount = parseAmountItem(rec);
  const rawAsset = cleanText(rec.asset ?? rec.symbol, 24);
  const asset = parsedAmount?.asset ?? (rawAsset && ASSET_SYMBOL_RE.test(rawAsset) ? rawAsset : undefined);
  if (!asset) return undefined;
  const amount = parsedAmount?.amount ?? "0";
  const statusRaw = cleanText(rec.status, 32)?.toLowerCase();
  const txCandidate = cleanText(rec.txHash ?? rec.tx_hash ?? rec.hash, 80);
  const txHash = txCandidate && TX_HASH_RE.test(txCandidate) ? (txCandidate as Hex) : undefined;
  const status: DripTransferStatus =
    statusRaw === "confirmed" || statusRaw === "ok" || statusRaw === "success"
      ? "confirmed"
      : statusRaw === "sent"
        ? "sent"
        : statusRaw === "planned"
          ? "planned"
          : statusRaw === "reverted"
            ? "reverted"
            : statusRaw === "unknown"
              ? "unknown"
              : statusRaw === "failed" || statusRaw === "error"
                ? "failed"
                : txHash
                  ? "sent"
                  : "planned";
  const signed = parseSignedTxList(rec.signed);
  return {
    asset,
    amount,
    rawAmount: parsedAmount?.rawAmount,
    decimals: parsedAmount?.decimals,
    contract: parsedAmount?.contract,
    status,
    txHash,
    hashscanUrl: parseHashscanUrl(rec.hashscanUrl),
    signed,
    error: cleanText(rec.error ?? rec.reason),
  };
}

/** Parses a drip object returned by `POST /v1/drip`, `GET /v1/drip/status` (`lastDrip`), or error payloads (`drip`). */
export function parseDripRecord(raw: unknown): DripRecord | undefined {
  const rec = asRecord(raw);
  if (!rec) return undefined;
  const statusRaw = cleanText(rec.status, 32)?.toLowerCase();
  const rawTransfers = Array.isArray(rec.transfers) ? rec.transfers : [];
  const transfers = rawTransfers
    .slice(0, MAX_ITEMS)
    .map(parseTransferItem)
    .filter((item): item is DripTransfer => item !== undefined);

  let status: DripRecordStatus | undefined;
  if (statusRaw === "pending") status = "pending";
  else if (statusRaw === "confirmed") status = "confirmed";
  else if (statusRaw === "partial") status = "partial";
  else if (statusRaw === "unknown") status = "unknown";
  else if (statusRaw === "reverted") status = "reverted";
  else if (statusRaw === "failed") status = "failed";
  if (!status) return undefined;

  const addressRaw = cleanText(rec.address, 64);
  const address = addressRaw && isAddress(addressRaw, { strict: false }) ? getAddress(addressRaw.toLowerCase()) : undefined;

  return {
    id: cleanText(rec.id, 128),
    status,
    address,
    newAccount: typeof rec.newAccount === "boolean" ? rec.newAccount : undefined,
    createdAt: parseTimestampSeconds(rec.createdAt),
    nextEligibleAt: parseTimestampSeconds(rec.nextEligibleAt),
    transfers,
  };
}

/** Formats one drip amount with thousands grouping, e.g. `1,000 tUSDC` or `20 HBAR`. */
export function formatDripAmountLabel(item: Pick<DripAmount, "asset" | "amount">): string {
  const numeric = item.amount.trim();
  if (!/^\d+(?:\.\d+)?$/.test(numeric)) return `${numeric} ${item.asset}`;
  const [whole, frac] = numeric.split(".");
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const cleanFrac = frac ? frac.replace(/0+$/, "") : "";
  return cleanFrac ? `${grouped}.${cleanFrac} ${item.asset}` : `${grouped} ${item.asset}`;
}

/** Builds plain-language drip offer copy strictly from the drip API's `amounts` and `cooldownSeconds`. */
export function formatDripOffer(amounts: readonly DripAmount[], cooldownSeconds?: bigint): string {
  const labels = amounts.filter((a) => a.amount !== "0").map(formatDripAmountLabel);
  const assetList =
    labels.length === 0
      ? "test funds"
      : labels.length === 1
        ? labels[0]
        : labels.length === 2
          ? `${labels[0]} and ${labels[1]}`
          : `${labels.slice(0, -1).join(", ")}, and ${labels[labels.length - 1]}`;
  const effectiveCooldown = cooldownSeconds ?? DAY_SECONDS;
  const cadence =
    effectiveCooldown === DAY_SECONDS
      ? "Once a day."
      : `Once every ${formatDuration(effectiveCooldown)}.`;
  return `Get ${assetList} to try Frog Farm. ${cadence} No wallet signature needed.`;
}

/**
 * Parses and validates a `GET /v1/drip/status` JSON payload matching PR #70.
 * Requires a boolean `enabled` field, and when queried with an address (`expectAddressEligibility`),
 * requires a boolean `eligible` field when `enabled` is true so malformed 200 bodies never render "Ready".
 */
export function parseDripStatus(
  payload: unknown,
  opts?: { expectAddressEligibility?: boolean },
): DripStatus {
  const rec = asRecord(payload);
  if (!rec) throw new Error("Drip status response was not a JSON object.");
  if (typeof rec.enabled !== "boolean") {
    throw new Error("Drip status response is missing enabled status.");
  }
  const enabled = rec.enabled;
  if (rec.eligible !== undefined && typeof rec.eligible !== "boolean") {
    throw new Error("Drip status response had an invalid eligible field.");
  }
  const eligible = typeof rec.eligible === "boolean" ? rec.eligible : undefined;
  if (opts?.expectAddressEligibility && enabled && eligible === undefined) {
    throw new Error("Drip status response is missing eligibility for this address.");
  }
  const reason = cleanText(rec.reason, 64);
  const chainId = typeof rec.chainId === "number" && Number.isInteger(rec.chainId) ? rec.chainId : undefined;
  const cooldownSeconds = parseDurationSeconds(rec.cooldownSeconds) ?? DAY_SECONDS;

  const rawAmounts = Array.isArray(rec.amounts) ? rec.amounts : [];
  const amounts = rawAmounts
    .slice(0, MAX_ITEMS)
    .map(parseAmountItem)
    .filter((item): item is DripAmount => item !== undefined);

  const siteKeyCandidate = cleanText(rec.turnstileSiteKey, 128);
  const turnstileSiteKey =
    siteKeyCandidate && /^[\x21-\x7e]{1,128}$/.test(siteKeyCandidate) ? siteKeyCandidate : undefined;

  const addressRaw = cleanText(rec.address, 64);
  const address = addressRaw && isAddress(addressRaw, { strict: false }) ? getAddress(addressRaw.toLowerCase()) : undefined;
  const eligibleReason = cleanText(rec.eligibleReason, 64);
  const nextEligibleAt = parseTimestampSeconds(rec.nextEligibleAt);
  const lastDrip = parseDripRecord(rec.lastDrip);

  return {
    enabled,
    reason,
    chainId,
    cooldownSeconds,
    amounts,
    turnstileSiteKey,
    address,
    eligible,
    eligibleReason,
    nextEligibleAt,
    lastDrip,
  };
}

/** Parses a `POST /v1/drip` response (200, 202, or structured/non-JSON error) matching PR #70. */
export function parseDripPostResponse(
  payload: unknown,
  httpStatus: number,
  opts?: { idempotentReplay?: boolean; retryAfterHeader?: string | null },
): DripPostResult {
  if (httpStatus === 200 || httpStatus === 202) {
    const drip = parseDripRecord(payload);
    if (drip) {
      return {
        ok: true,
        httpStatus,
        idempotentReplay: Boolean(opts?.idempotentReplay),
        drip,
      };
    }
    return {
      ok: false,
      httpStatus,
      error: "bad-response",
      message: "Received an unexpected response from the test funds drip.",
    };
  }

  const rec = asRecord(payload);
  const errorCode = cleanText(rec?.error, 64);
  const nextEligibleAt = parseTimestampSeconds(rec?.nextEligibleAt);
  const retryAfterSeconds =
    parseRetryAfterSeconds(rec?.retryAfterSeconds) ?? parseRetryAfterSeconds(opts?.retryAfterHeader);
  const drip = parseDripRecord(rec?.drip);

  if (errorCode) {
    return {
      ok: false,
      httpStatus,
      error: errorCode,
      message: dripErrorMessage(errorCode, {
        nextEligibleAt,
        retryAfterSeconds,
        fallback: cleanText(rec?.message),
      }),
      retryAfterSeconds,
      nextEligibleAt,
      drip,
    };
  }

  // Non-JSON responses (for example Cloudflare WAF 403 / 429 HTML)
  if (httpStatus === 429) {
    return {
      ok: false,
      httpStatus,
      error: "rate-limited",
      message: retryAfterSeconds
        ? `Too many requests right now. Try again in ${formatDuration(BigInt(retryAfterSeconds))}.`
        : "Too many requests right now. Wait a bit and try again.",
      retryAfterSeconds,
    };
  }
  if (httpStatus === 403) {
    return {
      ok: false,
      httpStatus,
      error: "blocked",
      message: "The request was blocked before reaching the drip service. Refresh and try again.",
    };
  }
  return {
    ok: false,
    httpStatus,
    error: "unavailable",
    message: dripErrorMessage("unavailable", { retryAfterSeconds, fallback: cleanText(rec?.message) }),
    retryAfterSeconds,
  };
}

/** Reads drip status, eligibility, amounts, turnstileSiteKey, and lastDrip via `GET /v1/drip/status`. */
export async function fetchDripStatus(
  config: ChainConfig,
  address?: Address | string,
  opts?: { fetch?: typeof globalThis.fetch; signal?: AbortSignal },
): Promise<DripStatus> {
  const drip = dripConfig(config);
  if (!drip) throw new Error(`No test funds drip is configured on ${config.name}.`);
  const fetchFn = opts?.fetch ?? globalThis.fetch;
  let query = "";
  if (address !== undefined && address.trim() !== "") {
    const parsed = parseRecipientAddress(address);
    if (!parsed.valid) throw new Error(parsed.empty ? "Enter a wallet address." : parsed.error);
    query = `?address=${encodeURIComponent(parsed.address)}`;
  }
  const response = await fetchFn(`${drip.url}/v1/drip/status${query}`, {
    method: "GET",
    headers: { Accept: "application/json" },
    signal: opts?.signal,
  });
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new Error(`Could not read drip status on ${config.name}.`);
  }
  if (!response.ok) {
    const rec = asRecord(body);
    const code = cleanText(rec?.error, 64);
    throw new Error(dripErrorMessage(code, { fallback: cleanText(rec?.message) ?? `Drip status failed with HTTP ${response.status}.` }));
  }
  return parseDripStatus(body, { expectAddressEligibility: query !== "" });
}

/**
 * Requests a testnet drip transfer via `POST /v1/drip { address, turnstileToken, idempotencyKey? }`
 * with no wallet signature. Only sends fields defined in the PR #70 contract.
 */
export async function requestDrip(
  config: ChainConfig,
  input: DripRequestInput,
  opts?: { fetch?: typeof globalThis.fetch; signal?: AbortSignal },
): Promise<DripPostResult> {
  const drip = dripConfig(config);
  if (!drip) throw new Error(`No test funds drip is configured on ${config.name}.`);
  const parsed = parseRecipientAddress(input.address);
  if (!parsed.valid) throw new Error(parsed.empty ? "Enter a wallet address." : parsed.error);

  const payload: { address: Address; turnstileToken: string; idempotencyKey?: string } = {
    address: parsed.address,
    turnstileToken: input.turnstileToken,
  };
  if (input.idempotencyKey && IDEMPOTENCY_KEY_RE.test(input.idempotencyKey)) {
    payload.idempotencyKey = input.idempotencyKey;
  }

  const fetchFn = opts?.fetch ?? globalThis.fetch;
  const response = await fetchFn(`${drip.url}/v1/drip`, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
    signal: opts?.signal,
  });
  let body: unknown = undefined;
  try {
    body = await response.json();
  } catch {
    body = undefined;
  }
  return parseDripPostResponse(body, response.status, {
    idempotentReplay: response.headers.get("Idempotent-Replay")?.toLowerCase() === "true",
    retryAfterHeader: response.headers.get("Retry-After"),
  });
}
