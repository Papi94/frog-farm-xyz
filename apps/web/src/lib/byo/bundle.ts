import { isAddress, keccak256, zeroAddress, type Address, type Hex } from "viem";
import { decimal, type AuthorizationRequest } from "../reports/envelopes";
import { exact, object, strictJson } from "../reports/json";
import { decodePayloadBytes, MAX_PAYLOAD_BYTES } from "../reports/payload";
import type { GrantParamsInput } from "../vaultCalls";

export type VerificationCode =
  | "malformed" | "chain-mismatch" | "bad-signature" | "signer-mismatch"
  | "operator-equals-reporter" | "nonzero-playbook" | "bad-expiry" | "expired" | "clock-skew"
  | "unknown-kind" | "payload-hash-mismatch" | "payload-invalid" | "payload-too-large"
  | "text-invalid" | "reporter-not-authorized";

export class ByoError extends Error {
  constructor(readonly code: VerificationCode) {
    super(code);
    this.name = "ByoError";
  }
}

const MAX_BUNDLE_BYTES = 16_384;

export function decodeFragment(fragment: string): Uint8Array {
  const encoded = fragment.startsWith("#") ? fragment.slice(1) : fragment;
  if (Math.floor(encoded.length * 3 / 4) > MAX_BUNDLE_BYTES) throw new ByoError("payload-too-large");
  if (!/^[A-Za-z0-9_-]+$/.test(encoded) || encoded.includes("\n") || encoded.length % 4 === 1) {
    throw new ByoError("malformed");
  }
  const binary = atob(encoded.replace(/-/g, "+").replace(/_/g, "/"));
  const canonical = btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  if (canonical !== encoded) throw new ByoError("malformed");
  return Uint8Array.from(binary, (byte) => byte.charCodeAt(0));
}

/** Encodes raw UTF-8 JSON bytes into the canonical unpadded base64url `#fragment` format used by BYO links. */
export function encodeFragmentBytes(bytes: Uint8Array): string {
  if (bytes.length > MAX_BUNDLE_BYTES) throw new ByoError("payload-too-large");
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return `#${btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}`;
}

/** Encodes a stored `proposal-request.v1` JSON object into a U5 `#fragment` for full browser re-verification. */
export function encodeProposalRequestFragment(request: ProposalRequestWire): string {
  return encodeFragmentBytes(new TextEncoder().encode(JSON.stringify(request)));
}

export function parseObject(bytes: Uint8Array, code: VerificationCode): Record<string, unknown> {
  try {
    // Preserve a BOM so JSON.parse rejects it. The wire format is UTF-8 JSON.
    const value = strictJson(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes));
    if (object(value)) return value;
  } catch {
    // Diagnostics are fixed codes and never quote the incoming bundle.
  }
  throw new ByoError(code);
}

const identityKeys = ["vault", "operator", "issuedAt", "expiresAt", "playbookHash"];
const pairingKeys = [...identityKeys, "reporter", "initialProposalHash"];
const proposalKeys = [...identityKeys, "proposer", "nonce", "kind", "payloadHash", "basedOnBlock", "stateHash"];

type WireMessage = Record<string, string>;
type WireHeader = { schemaVersion: string; chainId: number };
type PairingWire = WireHeader & {
  pairing: WireMessage;
  operatorSignature: string;
  reporterSignature: string;
  initialProposalBase64?: string;
  agentName?: string;
  planNote?: string;
};
type ProposalWire = WireHeader & {
  proposal: WireMessage;
  signature: string;
  payloadBase64: string;
  authorization?: unknown;
};

/** Wire format of `schemas/byo/proposal-request.v1.schema.json` carried in links and GET /v1/vaults/{v}/proposals. */
export type ProposalRequestWire = {
  schemaVersion: "1";
  chainId: number;
  proposal: {
    vault: Address;
    operator: Address;
    proposer: Address;
    nonce: string;
    issuedAt: string;
    expiresAt: string;
    kind: ProposalKind | "adapter.enable";
    payloadHash: Hex;
    playbookHash: Hex;
    basedOnBlock: string;
    stateHash: Hex;
  };
  payloadBase64: string;
  signature: Hex;
  authorization?: AuthorizationRequest;
};

export function hasMembers(value: Record<string, unknown>, required: readonly string[], optional: readonly string[]) {
  return required.every((key) => Object.hasOwn(value, key)) &&
    Object.keys(value).every((key) => required.includes(key) || optional.includes(key));
}

function decodeBundle(bytes: Uint8Array, messageKey: "pairing" | "proposal", fields: string[], strings: string[], optional: string[]) {
  if (bytes.length > MAX_BUNDLE_BYTES) throw new ByoError("payload-too-large");
  const value = parseObject(bytes, "malformed");
  const message = value[messageKey];
  if (!hasMembers(value, ["schemaVersion", "chainId", messageKey, ...strings], optional) ||
      typeof value.schemaVersion !== "string" || typeof value.chainId !== "number" ||
      !Number.isSafeInteger(value.chainId) || value.chainId < 0 ||
      strings.some((key) => typeof value[key] !== "string") ||
      !exact(message, fields) || fields.some((key) => typeof message[key] !== "string")) {
    throw new ByoError("malformed");
  }
  return value;
}

export function decodePairingBundle(bytes: Uint8Array): PairingWire {
  const optional = ["initialProposalBase64", "agentName", "planNote"];
  const value = decodeBundle(bytes, "pairing", pairingKeys, ["operatorSignature", "reporterSignature"], optional);
  if (optional.some((key) => Object.hasOwn(value, key) && typeof value[key] !== "string")) {
    throw new ByoError("malformed");
  }
  return value as PairingWire;
}

export function decodeProposalRequest(bytes: Uint8Array): ProposalWire {
  const value = decodeBundle(bytes, "proposal", proposalKeys, ["signature", "payloadBase64"], ["authorization"]);
  if (Object.hasOwn(value, "authorization")) {
    const auth = value.authorization;
    const fields = ["vault", "operator", "reporter", "grantId", "nonce", "expiresAt"];
    if (!exact(auth, ["schemaVersion", "chainId", "authorization", "signature"]) ||
        !exact(auth.authorization, fields)) throw new ByoError("malformed");
  }
  return value as ProposalWire;
}

export type ProposalKind = ProposalPayload["kind"];
export type GrantFields = Omit<GrantParamsInput, "operator">;
type ReasonKind = keyof typeof reasonValue;
type ReasonField = { key: string; kind: ReasonKind; value: string; decimals?: number; symbol?: string };
export type ProposalReason = { code: string; fields: ReasonField[] };
export type ProposalPayload = { reason?: ProposalReason } & (
  | { kind: "permit.grant"; grant: GrantFields }
  | { kind: "permit.change"; grant: GrantFields; replaceGrantIds: bigint[] }
  | { kind: "permit.revoke"; grantIds: bigint[] }
);

export function isProposalKind(value: string): value is ProposalKind {
  return value === "permit.grant" || value === "permit.change" || value === "permit.revoke";
}

const hashPattern = /^0x[0-9a-f]{64}$/;
export function isBytes32(value: unknown): value is Hex {
  return typeof value === "string" && value.length === 66 && hashPattern.test(value);
}

export function wireAddress(value: string): Address {
  if (!isAddress(value)) throw new ByoError("malformed");
  return value.toLowerCase() as Address;
}

const symbolPattern = /^[A-Za-z0-9.]{1,16}$/;
const reasonValue = {
  bps: /^(0|-?[1-9][0-9]{0,18})$/,
  "price-e8": /^(0|-?[1-9][0-9]{0,18})$/,
  count: /^(0|[1-9][0-9]{0,18})$/,
  seconds: /^(0|[1-9][0-9]{0,18})$/,
  time: /^(0|[1-9][0-9]{0,18})$/,
  prob: /^(0|[1-9][0-9]{0,3}|10000)$/,
  amount: /^(0|[1-9][0-9]{0,77})$/,
  symbol: symbolPattern,
  name: /^[a-z0-9-]{1,32}$/,
};

function matches(value: unknown, pattern: RegExp): value is string {
  return typeof value === "string" && pattern.exec(value)?.[0] === value;
}

function validReason(value: unknown): value is ProposalReason {
  if (!exact(value, ["code", "fields"]) || !matches(value.code, /^(x-)?[a-z][a-z0-9]*(-[a-z0-9]+)*$/) ||
      value.code.length > 48 || !Array.isArray(value.fields) || value.fields.length > 8) return false;
  const keys = new Set<string>();
  return value.fields.every((field: unknown) => {
    if (!object(field) || typeof field.kind !== "string" || !Object.hasOwn(reasonValue, field.kind)) return false;
    const kind = field.kind as ReasonKind;
    const members = kind === "amount" ? ["key", "kind", "value", "decimals", "symbol"] : ["key", "kind", "value"];
    if (!exact(field, members) || !matches(field.key, /^[a-zA-Z][a-zA-Z0-9]{0,23}$/) ||
        keys.has(field.key) || !matches(field.value, reasonValue[kind])) return false;
    keys.add(field.key);
    return kind !== "amount" || (typeof field.decimals === "number" && Number.isInteger(field.decimals) &&
      field.decimals >= 0 && field.decimals <= 36 && matches(field.symbol, symbolPattern));
  });
}

function grantAddress(value: unknown): value is Address {
  return typeof value === "string" && isAddress(value) && value.toLowerCase() !== zeroAddress;
}

function positiveUint32(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 0xffffffff;
}

function parseGrant(grant: unknown): GrantFields {
  if (!exact(grant, ["adapter", "tokenIn", "tokenOut", "maxAmountPerTrade", "totalBudget", "expiry",
    "maxExecutionsPerWindow", "windowSeconds", "routeHashes"])) throw new ByoError("payload-invalid");
  const { adapter, tokenIn, tokenOut, maxAmountPerTrade, totalBudget, expiry, maxExecutionsPerWindow,
    windowSeconds, routeHashes } = grant;
  if (!grantAddress(adapter) || !grantAddress(tokenIn) || !grantAddress(tokenOut) ||
      tokenIn.toLowerCase() === tokenOut.toLowerCase() ||
      !decimal(maxAmountPerTrade, 256) || !decimal(totalBudget, 256) || BigInt(maxAmountPerTrade) > BigInt(totalBudget) ||
      !matches(expiry, /^[1-9][0-9]{0,12}$/) || !positiveUint32(maxExecutionsPerWindow) || !positiveUint32(windowSeconds) ||
      !Array.isArray(routeHashes) || routeHashes.length < 1 || routeHashes.length > 16 ||
      !routeHashes.every(isBytes32) || new Set(routeHashes).size !== routeHashes.length) {
    throw new ByoError("payload-invalid");
  }
  return { adapter, tokenIn, tokenOut, maxAmountPerTrade: BigInt(maxAmountPerTrade), totalBudget: BigInt(totalBudget),
    expiry: BigInt(expiry), maxExecutionsPerWindow, windowSeconds, routeHashes };
}

function parseIds(value: unknown): bigint[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 8 || new Set(value).size !== value.length ||
      !value.every((id) => decimal(id, 256))) throw new ByoError("payload-invalid");
  return value.map((id: string) => BigInt(id));
}

export function parseProposalPayload(bytes: Uint8Array, kind: ProposalKind): ProposalPayload {
  if (bytes.length > MAX_PAYLOAD_BYTES) throw new ByoError("payload-too-large");
  const value = parseObject(bytes, "payload-invalid");
  const fields = kind === "permit.revoke" ? ["grantIds"]
    : kind === "permit.change" ? ["grant", "replaceGrantIds"] : ["grant"];
  if (!hasMembers(value, ["schemaVersion", "kind", ...fields], ["reason"]) ||
      value.schemaVersion !== "1" || value.kind !== kind ||
      (Object.hasOwn(value, "reason") && !validReason(value.reason))) throw new ByoError("payload-invalid");
  const reason = value.reason as ProposalReason | undefined;
  if (kind === "permit.revoke") return { kind, grantIds: parseIds(value.grantIds), reason };
  const grant = parseGrant(value.grant);
  if (kind === "permit.change") return { kind, grant, replaceGrantIds: parseIds(value.replaceGrantIds), reason };
  return { kind, grant, reason };
}

export function verifyPayload(encoded: string, hash: Hex, kind: ProposalKind) {
  const bytes = encoded === "" ? new Uint8Array() : decodePayloadBytes(encoded);
  if (typeof bytes === "string") throw new ByoError(bytes);
  if (keccak256(bytes) !== hash) throw new ByoError("payload-hash-mismatch");
  return { payload: parseProposalPayload(bytes, kind), payloadBytes: bytes };
}
