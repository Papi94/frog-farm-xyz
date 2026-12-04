import { formatUnits, getAddress, isAddress, zeroAddress, type Address, type Hex } from "viem";
import type { ChainConfig } from "@/config/chains";
import { formatDuration } from "./format";

/**
 * Typed client for the Frog Farm testnet drip API (e.g. `https://drip-hedera.frogfarm.xyz`).
 * On testnets where a drip URL is configured, the API sends gas + demo tokens directly with
 * no wallet signature, gated by Cloudflare Turnstile. Stays off until configured; never on mainnets.
 */

export const BASE_SEPOLIA_GAS_FAUCET_URL = "https://portal.cdp.coinbase.com/products/faucet";

/** Vault creation on Hedera testnet uses ~5 HBAR; suggest funding below 6 HBAR. */
export const HEDERA_MIN_VAULT_CREATE_HBAR = 6n;

const TX_HASH_RE = /^0x[0-9a-fA-F]{64}$/;
const DAY_SECONDS = 86_400n;
const MAX_ITEMS = 12;
const MAX_TEXT_LEN = 240;

export interface DripConfig {
  url: string;
  turnstileSiteKey?: string;
}

export interface DripAmount {
  symbol: string;
  /** Human-readable decimal amount string from the drip API, e.g. "20", "1000", "0.01". */
  amount: string;
  /** ERC-20 address when applicable; omitted for native currency (HBAR). */
  token?: Address;
  decimals?: number;
}

export interface DripTransfer {
  symbol: string;
  amount: string;
  status: "sent" | "failed" | "skipped";
  txHash?: Hex;
  error?: string;
  token?: Address;
}

export type DripEligibilityStatus = "eligible" | "cooldown" | "paused";

export interface DripStatus {
  status: DripEligibilityStatus;
  /** Next eligible time in unix seconds when `status === "cooldown"`. */
  nextEligibleAt?: bigint;
  /** Cooldown window in seconds if returned by the API. */
  cooldownSeconds?: bigint;
  /** Assets and amounts returned by the drip API. */
  amounts: readonly DripAmount[];
  message?: string;
  /** Optional Turnstile site key served by the drip API if not set in build-time env. */
  turnstileSiteKey?: string;
}

export type DripOutcomeStatus = "sent" | "partial" | "cooldown" | "paused" | "failed";

export interface DripResult {
  status: DripOutcomeStatus;
  transfers: readonly DripTransfer[];
  nextEligibleAt?: bigint;
  message?: string;
}

export interface DripRequestInput {
  address: Address | string;
  turnstileToken: string;
}

export type RecipientAddressResult =
  | { valid: true; address: Address }
  | { valid: false; empty: true }
  | { valid: false; empty: false; error: string };

/**
 * Checksum-tolerant client-side validation for a typed or pasted EVM wallet address.
 * Accepts any 0x + 40 hex character address regardless of casing and normalizes it to EIP-55 checksum.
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

/** Returns the chain's drip API config only on testnets where a drip URL is configured. Never on mainnets. */
export function dripConfig(config: ChainConfig): DripConfig | undefined {
  return config.testnet && config.drip?.url ? config.drip : undefined;
}

/**
 * True when a Hedera testnet wallet has less than 6 HBAR (vault creation costs ~5 HBAR)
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
    // Values > 1e12 are epoch milliseconds; normalize to seconds.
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
  const symbol = cleanText(rec.symbol ?? rec.asset, 24);
  if (!symbol) return undefined;
  const decimals =
    typeof rec.decimals === "number" && Number.isInteger(rec.decimals) && rec.decimals >= 0 && rec.decimals <= 36
      ? rec.decimals
      : undefined;
  let amount = parseDecimalAmount(rec.amount ?? rec.displayAmount ?? rec.formatted);
  if (!amount && decimals !== undefined) {
    const rawUnits = rec.rawAmount ?? rec.amountRaw ?? rec.units;
    if (typeof rawUnits === "string" && /^\d+$/.test(rawUnits.trim())) {
      amount = formatUnits(BigInt(rawUnits.trim()), decimals);
    }
  }
  if (!amount) return undefined;
  const tokenRaw = cleanText(rec.token ?? rec.address, 64);
  const token = tokenRaw && isAddress(tokenRaw, { strict: false }) ? getAddress(tokenRaw) : undefined;
  return { symbol, amount, token, decimals };
}

function parseTransferItem(raw: unknown): DripTransfer | undefined {
  const rec = asRecord(raw);
  if (!rec) return undefined;
  const parsedAmount = parseAmountItem(rec);
  const symbol = parsedAmount?.symbol ?? cleanText(rec.symbol ?? rec.asset, 24);
  if (!symbol) return undefined;
  const amount = parsedAmount?.amount ?? "0";
  const statusRaw = cleanText(rec.status, 32)?.toLowerCase();
  const txCandidate = cleanText(rec.txHash ?? rec.tx_hash ?? rec.hash, 80);
  const txHash = txCandidate && TX_HASH_RE.test(txCandidate) ? (txCandidate as Hex) : undefined;
  const status: DripTransfer["status"] =
    statusRaw === "sent" || statusRaw === "confirmed" || statusRaw === "ok" || statusRaw === "success"
      ? "sent"
      : statusRaw === "skipped"
        ? "skipped"
        : statusRaw === "failed" || statusRaw === "error"
          ? "failed"
          : txHash
            ? "sent"
            : "failed";
  const error = cleanText(rec.error ?? rec.reason);
  return { symbol, amount, status, txHash, error, token: parsedAmount?.token };
}

/** Formats one drip amount with thousands grouping, e.g. `1,000 tUSDC` or `20 HBAR`. */
export function formatDripAmountLabel(item: Pick<DripAmount, "symbol" | "amount">): string {
  const numeric = item.amount.trim();
  if (!/^\d+(?:\.\d+)?$/.test(numeric)) return `${numeric} ${item.symbol}`;
  const [whole, frac] = numeric.split(".");
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const cleanFrac = frac ? frac.replace(/0+$/, "") : "";
  return cleanFrac ? `${grouped}.${cleanFrac} ${item.symbol}` : `${grouped} ${item.symbol}`;
}

/** Builds plain-language drip offer copy strictly from the drip API's amounts and cooldown. */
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

/** Parses and validates a `GET /v1/drip/status` JSON payload. */
export function parseDripStatus(payload: unknown): DripStatus {
  const rec = asRecord(payload);
  if (!rec) throw new Error("Drip status response was not a JSON object.");

  const rawStatus = cleanText(rec.status, 32)?.toLowerCase();
  const nextEligibleAt = parseTimestampSeconds(
    rec.nextEligibleAt ?? rec.next_eligible_at ?? rec.nextClaimAt ?? rec.next_claim_at ?? rec.nextAt,
  );
  const cooldownSeconds = parseDurationSeconds(rec.cooldownSeconds ?? rec.cooldown_seconds);

  let status: DripEligibilityStatus;
  if (rawStatus === "paused" || rec.paused === true) {
    status = "paused";
  } else if (rawStatus === "cooldown" || rawStatus === "rate_limited" || (rec.eligible === false && nextEligibleAt !== undefined)) {
    status = "cooldown";
  } else if (rawStatus === "eligible" || rawStatus === "ready" || rec.eligible === true) {
    status = "eligible";
  } else if (rec.eligible === false) {
    status = "cooldown";
  } else {
    throw new Error("Drip status response did not include a recognized status.");
  }

  const rawAmounts = Array.isArray(rec.amounts)
    ? rec.amounts
    : Array.isArray(rec.payouts)
      ? rec.payouts
      : [];
  const amounts = rawAmounts
    .slice(0, MAX_ITEMS)
    .map(parseAmountItem)
    .filter((item): item is DripAmount => item !== undefined);

  const siteKeyCandidate = cleanText(rec.turnstileSiteKey ?? rec.turnstile_site_key, 128);
  const turnstileSiteKey =
    siteKeyCandidate && /^[\x21-\x7e]{1,128}$/.test(siteKeyCandidate) ? siteKeyCandidate : undefined;

  return {
    status,
    nextEligibleAt,
    cooldownSeconds,
    amounts,
    message: cleanText(rec.message ?? rec.reason),
    turnstileSiteKey,
  };
}

/** Parses and validates a `POST /v1/drip` JSON payload alongside its HTTP status code. */
export function parseDripResult(payload: unknown, httpStatus: number): DripResult {
  const rec = asRecord(payload);
  const rawTransfers = rec && Array.isArray(rec.transfers) ? rec.transfers : [];
  const transfers = rawTransfers
    .slice(0, MAX_ITEMS)
    .map(parseTransferItem)
    .filter((item): item is DripTransfer => item !== undefined);

  const nextEligibleAt = rec
    ? parseTimestampSeconds(rec.nextEligibleAt ?? rec.next_eligible_at ?? rec.nextClaimAt ?? rec.next_claim_at)
    : undefined;
  const message = rec ? cleanText(rec.message ?? rec.error ?? rec.reason) : undefined;
  const rawStatus = rec ? cleanText(rec.status, 32)?.toLowerCase() : undefined;

  if (httpStatus === 429 || rawStatus === "cooldown" || rawStatus === "rate_limited") {
    return { status: "cooldown", transfers, nextEligibleAt, message };
  }
  if (httpStatus === 503 || rawStatus === "paused") {
    return { status: "paused", transfers, nextEligibleAt, message };
  }

  const sentCount = transfers.filter((t) => t.status === "sent").length;
  const failedCount = transfers.filter((t) => t.status === "failed").length;

  if (rawStatus === "partial" || rawStatus === "partially_sent" || (sentCount > 0 && failedCount > 0)) {
    return { status: "partial", transfers, nextEligibleAt, message };
  }
  if (httpStatus >= 200 && httpStatus < 300 && (rawStatus === "sent" || rawStatus === "ok" || rawStatus === "success" || sentCount > 0)) {
    return { status: "sent", transfers, nextEligibleAt, message };
  }

  return {
    status: "failed",
    transfers,
    nextEligibleAt,
    message: message ?? `The drip request failed with status ${httpStatus}.`,
  };
}

/** Reads drip eligibility, cooldown time, and configured payout amounts for `address`. */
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
  if (response.status === 503) {
    const rec = asRecord(body);
    return {
      status: "paused",
      amounts: [],
      message: cleanText(rec?.message ?? rec?.error) ?? "The test funds drip is paused right now.",
    };
  }
  if (!response.ok) {
    const rec = asRecord(body);
    throw new Error(cleanText(rec?.message ?? rec?.error) ?? `Drip status failed with HTTP ${response.status}.`);
  }
  return parseDripStatus(body);
}

/** Requests a testnet drip transfer via `POST /v1/drip { address, turnstileToken }` with no wallet signature. */
export async function requestDrip(
  config: ChainConfig,
  input: DripRequestInput,
  opts?: { fetch?: typeof globalThis.fetch; signal?: AbortSignal },
): Promise<DripResult> {
  const drip = dripConfig(config);
  if (!drip) throw new Error(`No test funds drip is configured on ${config.name}.`);
  const parsed = parseRecipientAddress(input.address);
  if (!parsed.valid) throw new Error(parsed.empty ? "Enter a wallet address." : parsed.error);
  const fetchFn = opts?.fetch ?? globalThis.fetch;
  const response = await fetchFn(`${drip.url}/v1/drip`, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      address: parsed.address,
      turnstileToken: input.turnstileToken,
    }),
    signal: opts?.signal,
  });
  let body: unknown = undefined;
  try {
    body = await response.json();
  } catch {
    body = undefined;
  }
  return parseDripResult(body, response.status);
}
