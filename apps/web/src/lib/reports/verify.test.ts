
import { describe, expect, it } from "vitest";
import { keccak256, recoverAddress, toHex, zeroHash, type Address, type Hex } from "viem";
import spec from "../../../../../schemas/reports/eip712.json";
import vectors from "../../../../../schemas/reports/vectors.json";
import { isAuthorizationRequest, isReportRequest } from "./envelopes";
import { decodePayloadBytes, parsePayload } from "./payload";
import { verifyStream } from "./stream";
import { typedMessage, verifyAuthorization, verifyReport } from "./verify";

const authorization = vectors.authorizations[0].request;
const grant = { chainId: vectors.chainId, vault: vectors.vault as Address, grantId: 1n, operator: vectors.accounts[0].address as Address };
const now = BigInt(vectors.reports.at(-1)!.request.report.issuedAt);
const records = vectors.reports.map(({ request }) => ({
  ...request, receivedAt: Number(request.report.issuedAt),
  authorization: { authorization: authorization.authorization, signature: authorization.signature },
}));

describe("published Farmhand report vectors", () => {
  it("matches every domain and message type hash", () => {
    for (const [name, type] of Object.entries(spec.typeStrings)) {
      expect(keccak256(toHex(type))).toBe(vectors.typeHashes[name as keyof typeof spec.typeStrings]);
    }
  });

  it.each(vectors.authorizations)("reproduces $name", async (vector) => {
    expect(isAuthorizationRequest(vector.request)).toBe(true);
    if (!isAuthorizationRequest(vector.request)) throw new Error("Invalid fixture");
    const typed = typedMessage(vector.request);
    expect(typed).toEqual({
      ...vector.typedData, message: { ...vector.typedData.message, grantId: BigInt(vector.typedData.message.grantId),
        nonce: BigInt(vector.typedData.message.nonce), expiresAt: BigInt(vector.typedData.message.expiresAt) },
    });
    expect(vector.request.signature).toBe(vector.signature.hex);
    expect(await verifyAuthorization(vector.request, grant.operator)).toEqual({
      proof: { digest: vector.digest, structHash: vector.structHash, signer: vector.signer, domainSeparator: vectors.domainSeparators.ReporterAuthorization },
    });
  });

  it.each(vectors.reports)("reproduces $name", async (vector) => {
    expect(isReportRequest(vector.request)).toBe(true);
    if (!isReportRequest(vector.request)) throw new Error("Invalid fixture");
    expect(typedMessage(vector.request)).toEqual({
      ...vector.typedData, message: { ...vector.typedData.message, grantId: BigInt(vector.typedData.message.grantId),
        sequence: BigInt(vector.typedData.message.sequence), issuedAt: BigInt(vector.typedData.message.issuedAt) },
    });
    const bytes = decodePayloadBytes(vector.request.payloadBase64);
    expect(bytes).toEqual(new TextEncoder().encode(vector.payload));
    expect(vector.request.payloadBase64).toBe(vector.payloadBase64);
    expect(vector.request.signature).toBe(`${vector.signature.r}${vector.signature.s.slice(2)}${vector.signature.v.toString(16)}`);
    await expect(verifyReport(vector.request, authorization, grant, now, authorization)).resolves.toMatchObject({
      status: "verified", proof: {
        computedPayloadHash: vector.payloadHash,
        report: { digest: vector.digest, structHash: vector.structHash, signer: vector.signer, domainSeparator: vectors.domainSeparators.FarmhandReport },
      },
    });
  });

  it.each(vectors.reportsV2)("reproduces $name and binds verified settings", async (vector) => {
    if (!isReportRequest(vector.request)) throw new Error("Invalid v2 envelope fixture");
    const { report } = vector.request;
    const parsed = parsePayload(new TextEncoder().encode(vector.payload), report.kind);
    expect(parsed?.value.schemaVersion).toBe("2");
    if (parsed?.value.schemaVersion !== "2") throw new Error("Invalid v2 fixture");
    const settingsHash = parsed.value.settingsHash ?? null;
    const args = [vector.request, authorization] as const;
    const timestamp = BigInt(report.issuedAt);
    await expect(verifyReport(...args, grant, timestamp, authorization, async () => settingsHash)).resolves.toMatchObject({
      status: "verified", verified: true, sequence: report.sequence, grantId: report.grantId,
      settingsHash: settingsHash ?? undefined,
      eip712: {
        computedPayloadHash: vector.payloadHash,
        report: { digest: vector.digest, structHash: vector.structHash, signer: vector.signer, domainSeparator: vectors.domainSeparators.FarmhandReport },
      },
    });
    await expect(verifyReport(...args, grant, timestamp, authorization))
      .resolves.toMatchObject({ status: "pending", verified: false });
    await expect(verifyReport(...args, grant, timestamp, authorization, async () => zeroHash))
      .resolves.toMatchObject({ status: "failed", verified: false, failureCode: "payload-invalid" });
    if (settingsHash) {
      await expect(verifyReport(...args, grant, timestamp, authorization, async () => null))
        .resolves.toMatchObject({ status: "failed", failureCode: "payload-invalid" });
    }
  });

  it.each(vectors.negativeV2)("rejects $name with its published error", async (vector) => {
    await expect(verifyReport(vector.request, authorization, grant, BigInt(vector.request.report.issuedAt), authorization))
      .resolves.toMatchObject({ status: "failed", failureCode: vector.expectedError });
  });

  it.each(vectors.negative)("rejects $name with its published error", async (vector) => {
    const auth = vector.authorizationRequest ?? authorization;
    const result = vector.reportRequest
      ? await verifyReport(vector.reportRequest, auth, grant, BigInt(vector.reportRequest.report.issuedAt), auth)
      : await verifyAuthorization(auth, grant.operator);
    expect("code" in result ? result.code : undefined).toBe(vector.expectedError);
    const proof = "proof" in result ? ("status" in result ? result.proof.report : result.proof) : undefined;
    if (vector.digest) expect(proof?.digest).toBe(vector.digest);
    if (vector.expectedError === "bad-signature") {
      expect(proof?.signer).toBeUndefined();
      if (vector.digest && vector.recovered) {
        // The vector records what unchecked ecrecover would return.
        const signature = vector.reportRequest!.signature as Hex;
        expect(await recoverAddress({ hash: vector.digest as Hex, signature })).toBe(vector.recovered);
      }
    } else if (vector.recovered) {
      expect(proof?.signer).toBe(vector.recovered);
    }
  });
});

describe("withheld payloads (owner-only details)", () => {
  it("checks the report signature and reports withheld, not a hash mismatch", async () => {
    const request = { ...vectors.reports[0].request, payloadBase64: "" };
    await expect(verifyReport(request, authorization, grant, now, authorization)).resolves.toMatchObject({
      status: "failed", failureCode: "withheld", proof: { report: { signer: vectors.reports[0].signer } },
    });
    // A forged stub does not pass as withheld.
    const forged = { ...request, report: { ...request.report, sequence: "99" } };
    const result = await verifyReport(forged, authorization, grant, now, authorization);
    expect(result).toMatchObject({ status: "failed" });
    expect(result.status === "failed" && result.failureCode).not.toBe("withheld");
    const rows = await verifyStream([{ ...records[0], payloadBase64: "" }], authorization, grant, now, true);
    expect(rows[0].result).toMatchObject({ status: "failed", failureCode: "withheld" });
  });
});
