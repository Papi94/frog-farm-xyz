import type { Hex } from "viem";
import decision from "../../../../../schemas/reports/payloads/decision.v1.schema.json";
import execution from "../../../../../schemas/reports/payloads/execution-context.v1.schema.json";
import hold from "../../../../../schemas/reports/payloads/hold.v1.schema.json";
import decisionV2 from "../../../../../schemas/reports/payloads/decision.v2.schema.json";
import executionV2 from "../../../../../schemas/reports/payloads/execution-context.v2.schema.json";
import holdV2 from "../../../../../schemas/reports/payloads/hold.v2.schema.json";
import { catalogHasReason } from "./catalog";
import { decimal } from "./envelopes";
import { object, strictJson } from "./json";

const schemas = {
  decision: { "1": decision, "2": decisionV2 },
  hold: { "1": hold, "2": holdV2 },
  "execution-context": { "1": execution, "2": executionV2 },
};
export type ReportKind = keyof typeof schemas;

export type ReportFieldKind = "bps" | "count" | "seconds" | "time" | "price-e8" | "amount" | "symbol" | "name" | "prob";
export type ReportField = { key: string; kind: ReportFieldKind; value: string; decimals?: number; symbol?: string };
export type ReportReason = { code: string; fields: readonly ReportField[] };
export type ReportCheck = { name: string; ok: boolean };
export type ReportPosition = { asset: Hex; fills: string; fingerprint: Hex };
export type ReportStrategy = { name: string; version: string; rulebook?: string };
export type ReportProviderName = "rules" | "openrouter" | "jev" | "mock" | "external";
export type ReportProvider = { name: ReportProviderName; model?: string };
export type ReportCoalesce = { count: string; sinceAt: string };
export type HoldStateV2 = "starting" | "waiting" | "holding" | "paused" | "parked" | "finished";
type ReasonedPayloadV2 = {
  schemaVersion: "2";
  strategy: ReportStrategy;
  provider: ReportProvider;
  settingsHash?: Hex;
  dryRun: boolean;
  reasons: readonly ReportReason[];
  watch: readonly ReportReason[];
  position?: ReportPosition;
  checkedAt: string;
  nextCheckAt: string;
  checks: readonly ReportCheck[];
};
export type HoldPayloadV2 = ReasonedPayloadV2 & {
  state: HoldStateV2;
  reasonCode: string;
  coalesce: ReportCoalesce;
};
export type DecisionSimulationV2 = { ok: boolean; amountOut?: string; errorCode?: string; rateLimitedUntil?: number };
export type DecisionPayloadV2 = ReasonedPayloadV2 & {
  assetIn: Hex;
  assetOut: Hex;
  amountIn: string;
  minAmountOut: string;
  routeHash: Hex;
  routeSource?: "uniswap-api" | "static";
  quotedAmountOut?: string;
  deadline: number;
  expiresAt: number;
  simulation: DecisionSimulationV2;
  state: "buying" | "selling";
};
export type ExecutionContextPayloadV2 = {
  schemaVersion: "2";
  txHash: Hex;
  decisionSequence: string;
  simulatedAmountOut?: string;
  quotedAmountOut?: string;
  settingsHash?: Hex;
};
export type ReportPayloadV2 = HoldPayloadV2 | DecisionPayloadV2 | ExecutionContextPayloadV2;
type PayloadByKind = {
  decision: DecisionPayloadV2 | { schemaVersion: "1"; provider: { answer: { choice: "buy" | "sell" } }; assetIn: Hex; assetOut: Hex; simulation: { ok: boolean }; dryRun: boolean };
  hold: HoldPayloadV2 | { schemaVersion: "1"; reasonCode: string; summary?: string };
  "execution-context": ExecutionContextPayloadV2 | { schemaVersion: "1"; txHash: Hex; decisionSequence: string };
};
export type Payload = { [K in ReportKind]: { kind: K; value: PayloadByKind[K] } }[ReportKind];

type Rule = boolean | {
  type?: string;
  const?: string;
  enum?: readonly string[];
  $ref?: string;
  not?: Rule;
  allOf?: readonly Rule[];
  if?: Rule;
  then?: Rule;
  else?: Rule;
  pattern?: string;
  properties?: Record<string, Rule>;
  required?: readonly string[];
  additionalProperties?: boolean;
  items?: Rule;
  maxItems?: number;
  minItems?: number;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
};

const patterns = new Map<string, RegExp>();
function matches(value: unknown, rule: Rule, definitions: Record<string, Rule>): boolean {
  if (typeof rule === "boolean") return rule;
  if (rule.$ref) {
    const name = rule.$ref.slice("#/$defs/".length);
    if ((name === "uint" || name === "positiveUint") && !decimal(value, 256, name === "positiveUint")) return false;
    return matches(value, definitions[name], definitions);
  }
  if (rule.const !== undefined && value !== rule.const) return false;
  if (rule.enum && (typeof value !== "string" || !rule.enum.includes(value))) return false;
  if (rule.not && matches(value, rule.not, definitions)) return false;
  if (rule.pattern && typeof value === "string") {
    const pattern = patterns.get(rule.pattern) ?? new RegExp(rule.pattern.replace(/\$$/, "(?![\\s\\S])"));
    patterns.set(rule.pattern, pattern);
    if (!pattern.test(value)) return false;
  }
  if (rule.allOf?.some((part) => !matches(value, part, definitions))) return false;
  if (rule.if !== undefined) {
    const branch = matches(value, rule.if, definitions) ? rule.then : rule.else;
    if (branch !== undefined && !matches(value, branch, definitions)) return false;
  }
  // Conditional branches use object and array keywords without repeating their type.
  if ((rule.type === "object" || rule.type === undefined) && object(value)) {
    if (rule.required?.some((key) => !Object.hasOwn(value, key))) return false;
    if (!Object.entries(value).every(([key, child]) => rule.properties && Object.hasOwn(rule.properties, key)
      ? matches(child, rule.properties[key], definitions) : rule.additionalProperties !== false)) return false;
  }
  if ((rule.type === "array" || rule.type === undefined) && Array.isArray(value)) {
    if (value.length < (rule.minItems ?? 0) || value.length > (rule.maxItems ?? Infinity)) return false;
    const item = rule.items;
    if (item !== undefined && !value.every((entry) => matches(entry, item, definitions))) return false;
  }
  switch (rule.type) {
    case "object": return object(value);
    case "array": return Array.isArray(value);
    case "string":
      return typeof value === "string" && value.length >= (rule.minLength ?? 0) && value.length <= (rule.maxLength ?? Infinity);
    case "number":
    case "integer":
      return typeof value === "number" && Number.isFinite(value) && (rule.type !== "integer" || Number.isInteger(value)) &&
        value >= (rule.minimum ?? -Infinity) && value <= (rule.maximum ?? Infinity);
    case "boolean":
      return typeof value === "boolean";
    default:
      return rule.type === undefined;
  }
}

export const MAX_PAYLOAD_BYTES = 8192;
export function decodePayloadBytes(base64: string): Uint8Array | "payload-too-large" | "malformed" {
  if (base64.length > 10924) return "payload-too-large";
  if (base64.length < 4 || base64.length % 4 !== 0 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(base64)) return "malformed";
  const binary = atob(base64);
  if (btoa(binary) !== base64) return "malformed";
  return binary.length > MAX_PAYLOAD_BYTES ? "payload-too-large" : Uint8Array.from(binary, (byte) => byte.charCodeAt(0));
}

function validV2Reasons(payload: Payload): boolean {
  if (payload.kind === "execution-context" || payload.value.schemaVersion !== "2") return true;
  const { provider, strategy, reasons, watch } = payload.value;
  if (payload.kind === "hold" && payload.value.reasonCode !== reasons[0].code) return false;
  return [...reasons, ...watch].every(({ code, fields }) =>
    (code.startsWith("x-") ? provider.name === "external" : catalogHasReason(strategy.name, code)) &&
    new Set(fields.map(({ key }) => key)).size === fields.length);
}

export function parsePayload(bytes: Uint8Array, kind: ReportKind): Payload | undefined {
  if (bytes.length < 2 || bytes.length > MAX_PAYLOAD_BYTES) return;
  try {
    const value = strictJson(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes));
    if (!object(value) || (value.schemaVersion !== "1" && value.schemaVersion !== "2")) return;
    const schema = schemas[kind][value.schemaVersion];
    if (!matches(value, schema, schema.$defs)) return;
    if (kind === "execution-context" && !decimal(value.decisionSequence, 64)) return;
    const payload = { kind, value } as Payload;
    return validV2Reasons(payload) ? payload : undefined;
  } catch {
    return undefined;
  }
}
