import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { keccak256, recoverAddress, toHex, zeroHash, type Address, type Hex } from "viem";
import spec from "../../../../../schemas/reports/eip712.json";
import vectors from "../../../../../schemas/reports/vectors.json";
import { isAuthorizationRequest, isReportRequest } from "./envelopes";
import { strictJson } from "./json";
import { decodePayloadBytes, parsePayload, supportsPayloadSchema } from "./payload";
import { decisionFor, executionMatches } from "./presentation";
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

describe("report stream and chain evidence", () => {
  it("shows v2 history only after matching the verified plan hash", async () => {
    const [{ request, payload }] = vectors.reportsV2;
    const timestamp = BigInt(request.report.issuedAt);
    const signed = parsePayload(new TextEncoder().encode(payload), "decision");
    if (signed?.value.schemaVersion !== "2" || !signed.value.settingsHash) throw new Error("Invalid decision fixture");
    const { settingsHash } = signed.value;
    const row = {
      ...request, receivedAt: Number(timestamp),
      authorization: { authorization: authorization.authorization, signature: authorization.signature },
    };
    await expect(verifyStream([row], authorization, grant, timestamp, false, undefined, true, async () => settingsHash))
      .resolves.toMatchObject([{ result: {
        status: "verified",
        payload: { kind: "decision", value: { provider: { answer: { choice: "buy" } } } },
      } }]);
    await expect(verifyStream([row], authorization, grant, timestamp, false))
      .resolves.toMatchObject([{ result: { status: "failed", failureCode: "unavailable" } }]);
    expect(signed.value).not.toHaveProperty("provider.answer");
  });

  it("binds execution context to its verified decision's settings", async () => {
    const [decision, execution] = vectors.reportsV2;
    const payload = parsePayload(new TextEncoder().encode(decision.payload), "decision");
    if (payload?.value.schemaVersion !== "2") throw new Error("Invalid decision fixture");
    const { settingsHash } = payload.value;
    const entries = [decision, execution].map(({ request }) => ({
      ...request, receivedAt: Number(request.report.issuedAt),
      authorization: { authorization: authorization.authorization, signature: authorization.signature },
    }));
    const timestamp = BigInt(execution.request.report.issuedAt);
    const rows = await verifyStream(entries, authorization, grant, timestamp, false, undefined, true,
      async (value) => "checkedAt" in value ? settingsHash : undefined);
    expect(rows.map(({ result }) => result.status)).toEqual(["verified", "verified"]);
    expect(rows[1].result.proof.expectedSettingsHash).toBe(settingsHash);
    const orphan = await verifyStream(entries.slice(1), authorization, grant, timestamp, false);
    expect(orphan[0].result).toMatchObject({ status: "failed", failureCode: "unavailable" });
  });

  it("marks only the newest verified report stale and uses the greater of 15 minutes and twice the tick", async () => {
    const onThreshold = await verifyStream(records, authorization, grant, now + 900n, true);
    expect(onThreshold.map(({ result }) => result.status)).toEqual(["verified", "verified", "verified"]);
    const stale = await verifyStream(records, authorization, grant, now + 901n, true);
    expect(stale.at(-1)?.result).toMatchObject({ status: "stale", ageSeconds: 901n });
    expect(stale.slice(0, 2).map(({ result }) => result.status)).toEqual(["verified", "verified"]);
    const wider = await verifyStream(records, authorization, grant, now + 901n, true, 500n);
    expect(wider.at(-1)?.result.status).toBe("verified");
    const earlierPage = await verifyStream(records, authorization, grant, now + 901n, true, undefined, false);
    expect(earlierPage.at(-1)?.result.status).toBe("verified");
  });

  it("shows gaps without failing and rejects duplicates and reordering, including across a page boundary", async () => {
    const rows = await verifyStream([records[0], records[2], records[2], records[1]], authorization, grant, now, true);
    expect(rows[0].result.status).toBe("verified");
    expect(rows[1]).toMatchObject({ gap: 1n, result: { status: "verified" } });
    expect(rows.slice(2).map(({ result }) => result)).toMatchObject([
      { status: "failed", code: "sequence-not-increasing" }, { status: "failed", code: "sequence-not-increasing" },
    ]);
    const laterPage = await verifyStream([records[2]], authorization, grant, now, false);
    expect(laterPage[0].gap).toBeUndefined();
  });

  it("rejects signed timestamp inversions, nonce regressions, and conflicting authorizations at one nonce", async () => {
    const operator = privateKeyToAccount(generatePrivateKey());
    const reporter = privateKeyToAccount(generatePrivateKey());
    const template = vectors.reports[0].request;
    if (!isReportRequest(template)) throw new Error("Invalid fixture");
    const bound = { ...template.report, operator: operator.address, reporter: reporter.address };
    const evidence = { ...grant, operator: operator.address };
    const signedAuthorization = async (nonce: string, expiresAt: string) => {
      const message = { ...authorization.authorization, vault: grant.vault, operator: operator.address, reporter: reporter.address, nonce, expiresAt };
      const draft = { schemaVersion: "1" as const, chainId: grant.chainId, authorization: message, signature: "0x" as Hex };
      return { ...draft, signature: await operator.signTypedData(typedMessage(draft)) };
    };
    const [nonce1, nonce2, otherNonce2, nonce3] = await Promise.all([
      signedAuthorization("1", "1801353600"), signedAuthorization("2", "1801353600"),
      signedAuthorization("2", "1801353700"), signedAuthorization("3", "1801353600"),
    ]);
    const signedReport = async (sequence: string, issuedAt: bigint, auth: typeof nonce1) => {
      const draft = {
        schemaVersion: "1" as const, chainId: grant.chainId, signature: "0x" as Hex,
        report: { ...bound, kind: "decision" as const, payloadHash: bound.payloadHash as Hex, sequence, issuedAt: issuedAt.toString() },
        payloadBase64: records[0].payloadBase64,
      };
      return { ...draft, signature: await reporter.signTypedData(typedMessage(draft)), receivedAt: Number(issuedAt),
        authorization: { authorization: auth.authorization, signature: auth.signature } };
    };
    const entries = await Promise.all([
      signedReport("1", now - 10n, nonce2),
      signedReport("2", now - 20n, nonce2),
      signedReport("3", now, nonce1),
      signedReport("4", now, otherNonce2),
      signedReport("5", now, nonce3),
    ]);
    const results = (await verifyStream(entries, nonce3, evidence, now, true)).map(({ result }) => result);
    expect(results).toMatchObject([
      { status: "verified" }, { code: "sequence-not-increasing" }, { code: "stale-nonce" },
      { code: "stale-nonce" }, { status: "verified" },
    ]);
    await expect(verifyStream([entries[4]], nonce2, evidence, now, false))
      .resolves.toMatchObject([{ result: { code: "stale-nonce" } }]);
  });

  it("lets a new authorization epoch restart the sequence, and keeps order within each epoch", async () => {
    const operator = privateKeyToAccount(generatePrivateKey());
    const reporter = privateKeyToAccount(generatePrivateKey());
    const template = vectors.reports[0].request;
    if (!isReportRequest(template)) throw new Error("Invalid fixture");
    const bound = { ...template.report, operator: operator.address, reporter: reporter.address };
    const evidence = { ...grant, operator: operator.address };
    const signedAuthorization = async (nonce: string) => {
      const message = { ...authorization.authorization, vault: grant.vault, operator: operator.address, reporter: reporter.address, nonce, expiresAt: "1801353600" };
      const draft = { schemaVersion: "1" as const, chainId: grant.chainId, authorization: message, signature: "0x" as Hex };
      return { ...draft, signature: await operator.signTypedData(typedMessage(draft)) };
    };
    const [nonce1, nonce2] = await Promise.all([signedAuthorization("1"), signedAuthorization("2")]);
    const signedReport = async (sequence: string, issuedAt: bigint, auth: typeof nonce1) => {
      const draft = {
        schemaVersion: "1" as const, chainId: grant.chainId, signature: "0x" as Hex,
        report: { ...bound, kind: "decision" as const, payloadHash: bound.payloadHash as Hex, sequence, issuedAt: issuedAt.toString() },
        payloadBase64: records[0].payloadBase64,
      };
      return { ...draft, signature: await reporter.signTypedData(typedMessage(draft)), receivedAt: Number(issuedAt),
        authorization: { authorization: auth.authorization, signature: auth.signature } };
    };
    const entries = await Promise.all([
      signedReport("18446744073709551615", now - 30n, nonce1),
      signedReport("1", now - 20n, nonce2),
      signedReport("1", now - 10n, nonce2),
      signedReport("2", now - 25n, nonce2),
      signedReport("3", now, nonce2),
    ]);
    const rows = await verifyStream(entries, nonce2, evidence, now, false);
    expect(rows.map(({ result }) => result)).toMatchObject([
      { status: "verified" }, { status: "verified" }, { code: "sequence-not-increasing" },
      { code: "sequence-not-increasing" }, { status: "verified" },
    ]);
    const recovered = await verifyStream(entries.slice(1), nonce2, evidence, now, false);
    expect(recovered[0]).toMatchObject({ result: { status: "verified" } });
    expect(recovered[0].gap).toBeUndefined();
  });

  it("uses the chain operator, report time, and grant revocation time", async () => {
    const request = vectors.reports[0].request;
    const issuedAt = BigInt(request.report.issuedAt);
    await expect(verifyReport(request, authorization, { ...grant, operator: vectors.accounts[1].address as Address }, now, authorization))
      .resolves.toMatchObject({ code: "operator-mismatch" });
    await expect(verifyReport(request, authorization, { ...grant, revokedAt: issuedAt }, now, authorization))
      .resolves.toMatchObject({ code: "grant-revoked" });
    await expect(verifyReport(request, authorization, { ...grant, revokedAt: issuedAt + 1n }, now, authorization))
      .resolves.toMatchObject({ status: "verified" });
    await expect(verifyReport(request, authorization, { ...grant, revokedAt: null }, now, authorization))
      .resolves.toMatchObject({ code: "unavailable" });
    await expect(verifyReport(request, authorization, grant, issuedAt - 1n, authorization))
      .resolves.toMatchObject({ code: "clock-skew" });
  });

  it("rejects a valid historic report when the latest authorization is revoked, missing, or altered", async () => {
    const revocation = vectors.authorizations[1].request;
    for (const current of [revocation, null]) {
      const rows = await verifyStream(records, current, grant, now, true);
      expect(rows.every(({ result }) => result.status === "failed" && result.code === "reporter-not-authorized")).toBe(true);
    }
    const altered = { ...authorization, authorization: { ...authorization.authorization, nonce: "2" } };
    const rows = await verifyStream(records, altered, grant, now, true);
    expect(rows.every(({ result }) => result.status === "failed" && result.code === "signer-mismatch")).toBe(true);
  });

  it("only associates a verified execution note with its matching chain event and decision", async () => {
    const rows = await verifyStream(records, authorization, grant, now, true);
    const [, context] = rows;
    const payload = JSON.parse(vectors.reports[1].payload);
    const event = {
      kind: "Executed" as const, args: { grantId: 1n, operator: grant.operator, amountOut: 250n },
      blockNumber: 5n, logIndex: 0, transactionHash: payload.txHash as Hex,
    };
    expect(executionMatches(context, event)).toBe(true);
    expect(executionMatches(context, { ...event, args: { ...event.args, grantId: 2n } })).toBe(false);
    expect(executionMatches(context, { ...event, args: { ...event.args, operator: grant.vault } })).toBe(false);
    expect(executionMatches(context, { ...event, transactionHash: null })).toBe(false);
    expect(decisionFor(context, rows)).toBe(rows[0]);
    expect(decisionFor(context, rows.slice(1))).toBeUndefined();
    expect(event.args.amountOut).toBe(250n);
  });
});

describe("strict payload and envelope parsing", () => {
  it("supports every keyword used in every v2 payload schema", () => {
    const directory = new URL("../../../../../schemas/reports/payloads/", import.meta.url);
    const files = readdirSync(directory).filter((name) => name.endsWith(".v2.schema.json"));
    expect(files.length).toBeGreaterThan(0);
    for (const name of files) {
      const schema: unknown = JSON.parse(readFileSync(new URL(name, directory), "utf8"));
      expect(supportsPayloadSchema(schema), name).toBe(true);
    }
  });

  it.each([
    { oneOf: [{ const: "2" }] },
    { anyOf: [{ const: "2" }] },
    { if: { required: ["unused"] }, then: { format: "uri" } },
    { not: { properties: { values: { uniqueItems: true } } } },
    { $defs: { unused: { additionalProperties: { type: "string" } } } },
  ])("rejects unsupported schema keywords or forms, including unused branches", (schema) => {
    expect(supportsPayloadSchema(schema)).toBe(false);
  });

  const examples = new URL("../../../../../schemas/examples/reports/", import.meta.url);
  for (const kind of ["decision", "hold", "execution-context"] as const) {
    for (const version of ["1", "2"]) {
      for (const folder of ["valid", "invalid"]) {
        const path = new URL(kind + ".v" + version + "/" + folder + "/", examples);
        it("matches " + kind + " v" + version + " for all " + folder + " examples", () => {
          for (const filename of readdirSync(path)) {
            const raw = readFileSync(new URL(filename, path));
            expect(Boolean(parsePayload(raw, kind)), filename).toBe(folder === "valid");
          }
        });
      }
    }
  }

  it("rejects duplicate nested members, BOM, wrong kinds, malformed envelopes and noncanonical base64", () => {
    expect(() => strictJson('{"a":[{"a":1,"\\u0061":2}]}')).toThrow("Duplicate JSON member");
    expect(parsePayload(Uint8Array.from([239, 187, 191, 123, 125]), "hold")).toBeUndefined();
    expect(parsePayload(new TextEncoder().encode(vectors.reports[0].payload), "hold")).toBeUndefined();
    expect(decodePayloadBytes("e31=")).toBe("malformed");
    expect(decodePayloadBytes(btoa("x".repeat(8193)))).toBe("payload-too-large");
    expect(isReportRequest({ ...vectors.reports[0].request, extra: true })).toBe(false);
    expect(isAuthorizationRequest({ ...authorization, authorization: { ...authorization.authorization, nonce: "1\n" } })).toBe(false);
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
