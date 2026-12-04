import { formatUnits, parseUnits } from "viem";

/** `0x1234…abcd` for compact labels. Previews always show full addresses. */
export function shortAddress(address: string): string {
  return address.length > 12 ? `${address.slice(0, 6)}…${address.slice(-4)}` : address;
}

/** Token amount with decimals applied, e.g. `100.5 USDC`. */
export function formatTokenAmount(raw: bigint, decimals: number, symbol?: string): string {
  const value = formatUnits(raw, decimals);
  return symbol ? `${value} ${symbol}` : value;
}

/** The displayed native amount and the exact value sent through the chain's JSON-RPC. */
export function formatNativeValue(raw: bigint, currency: { symbol: string; decimals: number }): string {
  const unit = currency.symbol === "HBAR" ? "weibars" : "wei";
  return `${formatTokenAmount(raw, currency.decimals, currency.symbol)} (${raw} ${unit})`;
}

/** Raw integer plus its decimal reading, e.g. `100000000 (100 USDC)`. */
export function formatRawAmount(raw: bigint, decimals: number | undefined, symbol?: string): string {
  if (decimals === undefined) return `${raw.toString()} (decimals unknown)`;
  return `${raw.toString()} (${formatTokenAmount(raw, decimals, symbol)})`;
}

/** `100 bps (1.00%)`. */
export function formatBps(bps: number): string {
  return `${bps} bps (${(bps / 100).toFixed(2)}%)`;
}

/** Seconds as `25h`, `1h 30m`, `45s`, or `2d 3h`. */
export function formatDuration(totalSeconds: number | bigint): string {
  if (totalSeconds <= 0 || (typeof totalSeconds === "number" && !Number.isFinite(totalSeconds))) return "0s";
  const wholeSeconds = typeof totalSeconds === "bigint" ? totalSeconds : BigInt(Math.trunc(totalSeconds));
  const fraction = typeof totalSeconds === "number" ? totalSeconds % 1 : 0;
  const days = wholeSeconds / 86_400n;
  const hours = (wholeSeconds / 3_600n) % 24n;
  const minutes = (wholeSeconds / 60n) % 60n;
  const seconds = Number(wholeSeconds % 60n) + fraction;
  const parts: string[] = [];
  // Up to 48h reads better in hours, which is how feed heartbeats are usually quoted.
  const totalHours = days * 24n + hours;
  if (days > 0n && totalHours <= 48n) {
    parts.push(`${totalHours}h`);
  } else {
    if (days > 0n) parts.push(`${days}d`);
    if (hours > 0n) parts.push(`${hours}h`);
  }
  if (minutes > 0n) parts.push(`${minutes}m`);
  if (seconds > 0) parts.push(`${seconds}s`);
  return parts.join(" ");
}

/** Unix seconds as an ISO-8601 UTC string without milliseconds. */
export function formatUtc(unixSeconds: bigint | number): string {
  const ms = Number(unixSeconds) * 1000;
  if (!Number.isFinite(ms) || Math.abs(ms) > 8.64e15) return "out of range";
  return new Date(ms).toISOString().replace(".000Z", "Z");
}

/** `1767225600 (2026-01-01T00:00:00Z)`. */
export function formatTimestamp(unixSeconds: bigint): string {
  return `${unixSeconds.toString()} (${formatUtc(unixSeconds)})`;
}

/** Relative time such as `in 3h` or `2d ago`. */
export function formatRelative(unixSeconds: bigint, nowSeconds: bigint): string {
  const delta = Number(unixSeconds - nowSeconds);
  const label = formatDuration(Math.abs(delta)).split(" ")[0];
  return delta >= 0 ? `in ${label}` : `${label} ago`;
}

/** Parses a user-entered decimal amount. Returns undefined for empty, negative, or over-precise input. */
export function parseAmount(input: string, decimals: number): bigint | undefined {
  const trimmed = input.trim();
  if (!/^\d+(\.\d+)?$/.test(trimmed)) return undefined;
  const [, fraction = ""] = trimmed.split(".");
  if (fraction.length > decimals) return undefined;
  return parseUnits(trimmed, decimals);
}
