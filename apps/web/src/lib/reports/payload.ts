import type { Hex } from "viem";
import decision from "../../../../../schemas/reports/payloads/decision.v1.schema.json";
import execution from "../../../../../schemas/reports/payloads/execution-context.v1.schema.json";
import hold from "../../../../../schemas/reports/payloads/hold.v1.schema.json";
import { decimal } from "./envelopes";
import { object, strictJson } from "./json";

const schemas = { decision, hold, "execution-context": execution };
export type ReportKind = keyof typeof schemas;
type PayloadByKind = {
  decision: { provider: { answer: { choice: "buy" | "sell" } }; assetIn: Hex; assetOut: Hex; simulation: { ok: boolean }; dryRun: boolean };
  hold: { reasonCode: string; summary?: string };
  "execution-context": { txHash: Hex; decisionSequence: string };
};
export type Payload = { [K in ReportKind]: { kind: K; value: PayloadByKind[K] } }[ReportKind];

type Rule = {
  type?: string;
  const?: string;
  enum?: readonly string[];
  $ref?: string;
  not?: Rule;
  pattern?: string;
  properties?: Record<string, Rule>;
  required?: readonly string[];
  additionalProperties?: boolean;
  items?: Rule;
  maxItems?: number;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
};

const patterns = new Map<string, RegExp>();
function matches(value: unknown, rule: Rule, definitions: Record<string, Rule>): boolean {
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
  switch (rule.type) {
    case "object":
      return object(value) && (rule.required ?? []).every((key) => Object.hasOwn(value, key)) &&
        Object.entries(value).every(([key, child]) => rule.properties && Object.hasOwn(rule.properties, key)
          ? matches(child, rule.properties[key], definitions) : rule.additionalProperties !== false);
    case "array":
      return Array.isArray(value) && value.length <= (rule.maxItems ?? Infinity) &&
        (!rule.items || value.every((item) => matches(item, rule.items!, definitions)));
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

export function parsePayload(bytes: Uint8Array, kind: ReportKind): Payload | undefined {
  if (bytes.length < 2 || (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf)) return undefined;
  try {
    const value = strictJson(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    const schema = schemas[kind];
    if (!matches(value, schema, schema.$defs)) return undefined;
    if (kind === "execution-context" && (!object(value) || !decimal(value.decisionSequence, 64))) return undefined;
    return { kind, value } as Payload;
  } catch {
    return undefined;
  }
}
