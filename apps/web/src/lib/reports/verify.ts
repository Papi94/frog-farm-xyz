import { hashDomain, hashStruct, hashTypedData, keccak256, recoverAddress, zeroAddress, type Address, type Hex, type TypedData } from "viem";
import spec from "../../../../../schemas/reports/eip712.json";
import {
  bindingFields, isAuthorizationRequest, isReportRequest, same, type AuthorizationRequest, type ReportRequest,
} from "./envelopes";
import { decodePayloadBytes, parsePayload, type Payload, type ReportPayloadV2 } from "./payload";

export type VerificationCode =
  | "malformed" | "bad-signature" | "signer-mismatch" | "payload-hash-mismatch" | "payload-invalid" | "payload-too-large"
  | "reporter-not-authorized" | "authorization-expired" | "stale-nonce" | "sequence-not-increasing"
  | "unsupported-chain" | "unknown-vault" | "operator-mismatch" | "grant-revoked" | "clock-skew" | "unavailable"
  /** The indexer withheld the payload (owner-only details): the signature over the report checks, its content is hidden. */
  | "withheld";

export type SignatureProof = { digest: Hex; domainSeparator: Hex; structHash: Hex; signer?: Address };
export type ReportProof = {
  report?: SignatureProof;
  authorization?: SignatureProof;
  currentAuthorization?: SignatureProof;
  computedPayloadHash?: Hex;
  signedSettingsHash?: Hex;
  expectedSettingsHash?: Hex | null;
};
export type ProofEnvelopeMeta = {
  sequence?: string;
  grantId?: string;
  reporter?: Address;
  operator?: Address;
  payloadHash?: Hex;
  settingsHash?: Hex;
};

export type Failure = ProofEnvelopeMeta & {
  status: "failed";
  verified: false;
  failureCode: VerificationCode;
  eip712: ReportProof;
  /** Compatibility with the report history view. */
  code: VerificationCode;
  proof: ReportProof;
};
export type Verified = ProofEnvelopeMeta & {
  status: "verified";
  verified: true;
  eip712: ReportProof;
  proof: ReportProof;
  payload: Payload;
};
export type Pending = ProofEnvelopeMeta & { status: "pending"; verified: false };
export type ProofResult = Verified | Failure | Pending;
export type Verification = ProofResult;

export function failedProof(code: VerificationCode, proof: ReportProof = {}, meta: ProofEnvelopeMeta = {}): Failure {
  return { ...meta, status: "failed", verified: false, code, failureCode: code, eip712: proof, proof };
}

export type GrantEvidence = {
  chainId: number;
  vault: Address;
  grantId: bigint;
  operator: Address;
  /** undefined: grant is open; null: revoked but the chain timestamp could not be read. */
  revokedAt?: bigint | null;
};

/** Resolve the owner-verified settings for this report. Null means a known settings-free plan. */
export type ResolveReportSettings = (payload: ReportPayloadV2) => Promise<Hex | null | undefined>;

const order = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
function canonicalSignature(signature: Hex) {
  const v = signature.slice(-2);
  const r = BigInt(`0x${signature.slice(2, 66)}`);
  const s = BigInt(`0x${signature.slice(66, 130)}`);
  return (v === "1b" || v === "1c") && r > 0n && r < order && s > 0n && s <= order / 2n;
}

type TypedRequest = AuthorizationRequest | ReportRequest;
export function typedMessage(request: TypedRequest) {
  const primaryType = "report" in request ? "FarmhandReport" : "ReporterAuthorization";
  const message = "report" in request
    ? { ...request.report, grantId: BigInt(request.report.grantId), sequence: BigInt(request.report.sequence), issuedAt: BigInt(request.report.issuedAt) }
    : { ...request.authorization, grantId: BigInt(request.authorization.grantId), nonce: BigInt(request.authorization.nonce), expiresAt: BigInt(request.authorization.expiresAt) };
  const { name, version } = spec.domains[primaryType];
  const domainTypes = { EIP712Domain: spec.types.EIP712Domain };
  const types: TypedData = primaryType === "FarmhandReport"
    ? { ...domainTypes, FarmhandReport: spec.types.FarmhandReport }
    : { ...domainTypes, ReporterAuthorization: spec.types.ReporterAuthorization };
  return { domain: { name, version, chainId: request.chainId, verifyingContract: message.vault }, types, message, primaryType } as const;
}

async function signatureProof(request: TypedRequest, expected: Address): Promise<{ proof: SignatureProof; code?: VerificationCode }> {
  const typed = typedMessage(request);
  const proof: SignatureProof = {
    digest: hashTypedData(typed),
    domainSeparator: hashDomain({ domain: typed.domain, types: typed.types }),
    structHash: hashStruct({ data: typed.message, types: typed.types, primaryType: typed.primaryType }),
  };
  if (!canonicalSignature(request.signature)) return { proof, code: "bad-signature" };
  try {
    proof.signer = await recoverAddress({ hash: proof.digest, signature: request.signature });
    return { proof, code: same(proof.signer, expected) ? undefined : "signer-mismatch" };
  } catch {
    return { proof, code: "bad-signature" };
  }
}

/** Auth signature check also used for a grant's signed current authorization, including revocations. */
export async function verifyAuthorization(input: unknown, operator?: Address) {
  if (!isAuthorizationRequest(input)) return { code: "malformed" as const };
  return signatureProof(input, operator ?? input.authorization.operator);
}

export async function verifyReport(
  input: unknown, authorization: unknown, grant: GrantEvidence | undefined, now: bigint,
  current: unknown = null, resolveSettings?: ResolveReportSettings,
): Promise<ProofResult> {
  const proof: ReportProof = {};
  const meta: ProofEnvelopeMeta = {};
  const fail = (code: VerificationCode) => failedProof(code, proof, meta);
  const pending = (): Pending => ({ ...meta, status: "pending", verified: false });
  if (!isReportRequest(input)) return fail("malformed");
  const { report } = input;
  meta.sequence = report.sequence;
  meta.grantId = report.grantId;
  if (input.payloadBase64 === "") {
    // Withheld for owners only. The report is still signed; check that much so a forged stub is not "withheld".
    const signed = await signatureProof(input, report.reporter);
    proof.report = signed.proof;
    return fail(signed.code ?? "withheld");
  }
  const bytes = decodePayloadBytes(input.payloadBase64);
  if (typeof bytes === "string") return fail(bytes);
  const signed = await signatureProof(input, report.reporter);
  proof.report = signed.proof;
  proof.computedPayloadHash = keccak256(bytes);
  if (signed.code) return fail(signed.code);
  if (proof.computedPayloadHash !== report.payloadHash) return fail("payload-hash-mismatch");
  meta.reporter = signed.proof.signer;
  meta.payloadHash = proof.computedPayloadHash;
  const payload = parsePayload(bytes, report.kind);
  if (!payload) return fail("payload-invalid");
  if (!grant) return pending();
  if (input.chainId !== grant.chainId) return fail("unsupported-chain");
  if (!same(report.vault, grant.vault)) return fail("unknown-vault");
  if (BigInt(report.grantId) !== grant.grantId || !same(report.operator, grant.operator)) return fail("operator-mismatch");
  if (!authorization) return fail("reporter-not-authorized");
  if (!isAuthorizationRequest(authorization)) return fail("malformed");
  const auth = await signatureProof(authorization, grant.operator);
  proof.authorization = auth.proof;
  if (auth.code) return fail(auth.code);
  if (authorization.chainId !== input.chainId || !bindingFields.every((field) => same(report[field], authorization.authorization[field]))) {
    return fail("reporter-not-authorized");
  }

  meta.operator = auth.proof.signer;
  const issuedAt = BigInt(report.issuedAt);
  if (issuedAt > BigInt(authorization.authorization.expiresAt)) return fail("authorization-expired");
  if (grant.revokedAt === null) return fail("unavailable");
  if (grant.revokedAt !== undefined && issuedAt >= grant.revokedAt) return fail("grant-revoked");
  if (issuedAt > now) return fail("clock-skew");

  if (current !== null) {
    if (!isAuthorizationRequest(current)) return fail("malformed");
    const checked = await signatureProof(current, grant.operator);
    proof.currentAuthorization = checked.proof;
    if (checked.code) return fail(checked.code);
    const latest = current.authorization;
    if (current.chainId !== input.chainId || !same(latest.vault, grant.vault) ||
      latest.grantId !== report.grantId || !same(latest.operator, grant.operator) ||
      latest.reporter === zeroAddress || !same(latest.reporter, report.reporter)) return fail("reporter-not-authorized");
    if (BigInt(latest.nonce) < BigInt(authorization.authorization.nonce) ||
      (latest.nonce === authorization.authorization.nonce && checked.proof?.digest !== auth.proof?.digest)) return fail("stale-nonce");
    if (issuedAt > BigInt(latest.expiresAt)) return fail("authorization-expired");
  } else {
    return fail("reporter-not-authorized");
  }

  if (payload.value.schemaVersion === "2") {
    if ("checkedAt" in payload.value && BigInt(payload.value.checkedAt) > issuedAt) return fail("clock-skew");
    const signedHash = payload.value.settingsHash;
    const expectedHash = await resolveSettings?.(payload.value);
    proof.signedSettingsHash = signedHash;
    proof.expectedSettingsHash = expectedHash;
    if (expectedHash === undefined) return pending();
    if (expectedHash === null ? signedHash !== undefined : !signedHash || !same(signedHash, expectedHash)) {
      return fail("payload-invalid");
    }
    meta.settingsHash = signedHash;
  }
  return { ...meta, status: "verified", verified: true, eip712: proof, proof, payload };
}
