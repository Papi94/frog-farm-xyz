import { formatUnits } from "viem";
import catalog from "../../../../../schemas/reports/catalog.json";
import type { ReportField, ReportReason } from "./payload";

type Entry = { template: string; fields?: readonly { key: string; kind: string }[] };
type EntryMap = Readonly<Record<string, Entry>>;
const strategies: Readonly<Record<string, EntryMap>> = catalog.strategies;
const names: Readonly<Record<string, string>> = catalog.names;

function own<T>(map: Readonly<Record<string, T>> | undefined, key: string): T | undefined {
  return map && Object.hasOwn(map, key) ? map[key] : undefined;
}

function lookup(strategy: string, code: string) {
  return own(own(strategies, strategy), code) ?? own(catalog.shared, code);
}

/** A name field's plain text from the catalog, such as "Trench Digger" for trench-digger. */
export function catalogName(key: string): string | undefined {
  return own(names, key);
}

export function catalogHasReason(strategy: string, code: string): boolean {
  return lookup(strategy, code) !== undefined;
}

function formatSeconds(n: bigint): string {
  const unit = (count: bigint, word: string) => count + " " + word + (count === 1n ? "" : "s");
  if (n >= 172_800n && n % 86_400n === 0n) return unit(n / 86_400n, "day");
  if (n >= 3600n) {
    const minutes = n % 3600n / 60n;
    const hours = unit(n / 3600n, "hour");
    return minutes === 0n ? hours : hours + " " + unit(minutes, "minute");
  }
  return n >= 120n ? unit(n / 60n, "minute") : unit(n, "second");
}

const utcMonth = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const pad2 = (n: number | bigint) => n.toString().padStart(2, "0");

export function formatReportField(field: ReportField): string | undefined {
  const { value, kind } = field;
  if (kind === "name") return own(names, value);
  if (kind === "symbol") return value || undefined;
  const digits = /^[+-]?\d+$/.exec(value);
  if (!digits || digits[0] !== value) return;
  const n = BigInt(value);
  if (kind === "amount") {
    const { decimals, symbol } = field;
    if (decimals === undefined || !Number.isInteger(decimals) || decimals < 0 || decimals > 36 || !symbol) return;
    return formatUnits(n, decimals) + " " + symbol;
  }
  if (BigInt.asIntN(64, n) !== n) return;

  switch (kind) {
    case "bps": {
      const v = n < 0n ? BigInt.asIntN(64, -n) : n;
      const frac = v % 100n;
      return (n < 0n ? "-" : "") + (v / 100n) + (frac === 0n ? "" : "." + pad2(frac).replace(/0+$/, "")) + "%";
    }
    case "count": return n.toString();
    case "seconds": return formatSeconds(n);
    case "time": {
      // UTC calendar dates repeat every 400 years. Constrain the epoch to that window before using Date.
      const t = new Date(Number(n % 12_622_780_800n) * 1000);
      return utcMonth[t.getUTCMonth()] + " " + t.getUTCDate() + " " + pad2(t.getUTCHours()) + ":" + pad2(t.getUTCMinutes()) + " UTC";
    }
    case "price-e8": {
      const cents = (n < 0n ? BigInt.asIntN(64, -n) : n) / 1_000_000n;
      const dollars = (cents / 100n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
      return (n < 0n ? "-$" : "$") + dollars + (cents % 100n === 0n ? "" : "." + pad2(cents % 100n));
    }
    case "prob": {
      const bps = n < 0n ? 0n : n > 10_000n ? 10_000n : n;
      const fraction = (bps % 10_000n).toString().padStart(4, "0").replace(/(\d{2})0+$/, "$1");
      return (bps / 10_000n) + "." + fraction;
    }
  }
}

/** Missing or ill-typed fields fall back for the whole sentence. */
function renderEntry(entry: Entry | undefined, { code, fields }: ReportReason): string {
  if (!entry) {
    if (code.startsWith("x-")) return catalog.custom.template.replaceAll("{code}", () => "`" + code + "`");
    return catalog.fallback.template;
  }
  let sentence = entry.template;
  for (const want of entry.fields ?? []) {
    const field = fields.find(({ key }) => key === want.key);
    const formatted = field?.kind === want.kind ? formatReportField(field) : undefined;
    if (formatted === undefined) return catalog.fallback.template;
    sentence = sentence.replaceAll("{" + want.key + "}", () => formatted);
  }
  return sentence;
}

export function renderCatalogReason(reason: ReportReason, strategy?: string | null): string {
  return renderEntry(lookup(strategy ?? "", reason.code), reason);
}

export function renderPlanCatalogLine(code: string, fields: readonly ReportField[] = []): string {
  return renderEntry(own(catalog.plan, code), { code, fields });
}
