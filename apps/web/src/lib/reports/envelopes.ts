import { isAddress, zeroAddress, type Address, type Hex } from "viem";
import type { ReportKind } from "./payload";
import { exact } from "./json";

type Binding = { vault: Address; grantId: string; operator: Address; reporter: Address };
export type Authorization = Binding & { nonce: string; expiresAt: string };
export type Report = Binding & { sequence: string; issuedAt: string; kind: ReportKind; payloadHash: Hex };
export type AuthorizationRequest = { schemaVersion: "1"; chainId: number; authorization: Authorization; signature: Hex };
export type ReportRequest = { schemaVersion: "1"; chainId: number; report: Report; signature: Hex; payloadBase64: string };
export type ReportRecord = ReportRequest & {
  authorization: Pick<AuthorizationRequest, "authorization" | "signature">;
  receivedAt: number;
};

export const bindingFields = ["vault", "grantId", "operator", "reporter"] as const;
const reportFields = [...bindingFields, "sequence", "issuedAt", "kind", "payloadHash"];
const requestFields = ["schemaVersion", "chainId", "report", "signature", "payloadBase64"];

export const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
export function decimal(value: unknown, bits: 64 | 256, positive = true): value is string {
  return typeof value === "string" && value.length <= (bits === 64 ? 20 : 78) &&
    /^(0|[1-9][0-9]*)(?![\s\S])/.test(value) && (!positive || value !== "0") &&
    BigInt(value) < (1n << BigInt(bits));
}

function address(value: unknown, zero = false): value is Address {
  return typeof value === "string" && value.length === 42 && isAddress(value) && (zero || value !== zeroAddress);
}

function binding(value: Record<string, unknown>, allowRevocation = false) {
  return address(value.vault) && decimal(value.grantId, 256) && address(value.operator) &&
    address(value.reporter, allowRevocation) && !same(value.operator, value.reporter);
}

function signature(value: unknown): value is Hex {
  return typeof value === "string" && value.length === 132 && /^0x[0-9a-f]{130}$/.test(value);
}

function version(value: Record<string, unknown>) {
  return value.schemaVersion === "1" && typeof value.chainId === "number" &&
    Number.isInteger(value.chainId) && value.chainId >= 1 && value.chainId <= 0xffffffff;
}

function authorization(value: unknown, allowRevocation: boolean) {
  return exact(value, [...bindingFields, "nonce", "expiresAt"]) && binding(value, allowRevocation) &&
    decimal(value.nonce, 64) && decimal(value.expiresAt, 64, false);
}

function report(value: unknown) {
  return exact(value, reportFields) && binding(value) && decimal(value.sequence, 64) && decimal(value.issuedAt, 64) &&
    (value.kind === "decision" || value.kind === "hold" || value.kind === "execution-context") &&
    typeof value.payloadHash === "string" && value.payloadHash.length === 66 && /^0x[0-9a-f]{64}$/.test(value.payloadHash);
}

function request(value: Record<string, unknown>) {
  return version(value) && report(value.report) && signature(value.signature) && typeof value.payloadBase64 === "string";
}

export function isAuthorizationRequest(value: unknown): value is AuthorizationRequest {
  return exact(value, ["schemaVersion", "chainId", "authorization", "signature"]) && version(value) &&
    authorization(value.authorization, true) && signature(value.signature);
}

export function isReportRequest(value: unknown): value is ReportRequest {
  return exact(value, requestFields) && request(value);
}

export function isReportRecord(value: unknown): value is ReportRecord {
  return exact(value, [...requestFields, "authorization", "receivedAt"]) && request(value) &&
    exact(value.authorization, ["authorization", "signature"]) && authorization(value.authorization.authorization, false) &&
    signature(value.authorization.signature) && typeof value.receivedAt === "number" && Number.isInteger(value.receivedAt) &&
    value.receivedAt > 0 && value.receivedAt <= 1099511627775;
}
