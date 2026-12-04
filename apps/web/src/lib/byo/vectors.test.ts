import { readdirSync, readFileSync } from "node:fs";
import { hashDomain, hashStruct, keccak256, toHex, type Address } from "viem";
import { describe, expect, it } from "vitest";
import spec from "../../../../../schemas/byo/eip712-byo.json";
import vectors from "../../../../../schemas/byo/vectors.json";
import { decodeFragment, parseProposalPayload } from "./bundle";
import { fingerprintOf } from "./fingerprint";
import { stateHash, statePreimage, type ProposalState } from "./stateHash";
import { byoTypedData, verifyPairingBundle, verifyProposalRequest } from "./verify";

const encode = (json: string) => new TextEncoder().encode(json);
const chainId = vectors.chainId;

function compareState(raw: NonNullable<typeof vectors.cases[number]["vector"]["state"]>) {
  const state: ProposalState = {
    grants: raw.grants.map((grant) => ({
      ...grant,
      operator: grant.operator as Address, adapter: grant.adapter as Address,
      tokenIn: grant.tokenIn as Address, tokenOut: grant.tokenOut as Address,
      grantId: BigInt(grant.grantId), maxAmountPerTrade: BigInt(grant.maxAmountPerTrade),
      totalBudget: BigInt(grant.totalBudget), spent: BigInt(grant.spent),
      expiry: BigInt(grant.expiry), windowStart: BigInt(grant.windowStart),
    })),
    tokens: raw.tokens.map((token) => ({ ...token, token: token.token as Address, feed: token.feed as Address })),
    adapters: raw.adapters.map((adapter) => ({ ...adapter, adapter: adapter.adapter as Address })),
  };
  expect(statePreimage(state)).toBe(raw.preimage);
  expect(stateHash(state)).toBe(raw.stateHash);
}

function compareFingerprint(raw: NonNullable<typeof vectors.cases[number]["vector"]["fingerprint"]>) {
  const { vault, operator, reporter } = raw;
  expect(fingerprintOf(raw.chainId, vault as Address, operator as Address, reporter as Address)).toEqual({
    packed: raw.packed, hash: raw.hash, indexes: raw.indexes, words: raw.words,
    operatorSuffix: raw.operatorSuffix, display: raw.display,
  });
}

describe("shared D3 BYO vectors", () => {
  for (const { name, vector } of vectors.cases) {
    it(name, async () => {
      if (name.endsWith("-typehash")) {
        const primary = name.startsWith("pairing-") ? "AgentPairing" : "AgentProposal";
        const typeString = primary + "(" + spec.types[primary].map(({ name, type }) => type + " " + name).join(",") + ")";
        expect(keccak256(toHex(typeString))).toBe(vector.typeHash);
        const typed = byoTypedData(primary, chainId, { vault: vectors.vault as Address });
        expect(hashDomain({ domain: typed.domain, types: typed.types })).toBe(vector.domainSeparator);
        return;
      }
      if (!vector.bundleJSON) {
        if (vector.fingerprint) compareFingerprint(vector.fingerprint);
        else if (vector.state) compareState(vector.state);
        else throw new Error("Unhandled BYO vector");
        return;
      }

      const bytes = encode(vector.bundleJSON);
      if (vector.link) expect(decodeFragment(new URL(vector.link).hash)).toEqual(bytes);
      const verify = name.startsWith("pairing-") ? verifyPairingBundle : verifyProposalRequest;
      if (vector.expectedError) {
        await expect(verify(bytes, vector.bundle!.chainId)).rejects.toMatchObject({ code: vector.expectedError });
        return;
      }
      const verified = await verify(bytes, chainId);
      expect(verified.digest).toBe(vector.digest);
      expect(hashStruct({
        types: verified.typed.types,
        data: verified.typed.message,
        primaryType: verified.typed.primaryType,
      })).toBe(vector.structHash);

      const payloadBytes = "pairing" in verified ? verified.initial?.payloadBytes : verified.payloadBytes;
      if (vector.payload) expect(new TextDecoder().decode(payloadBytes)).toBe(vector.payload);
      if (vector.authorizationDigest) expect(verified).toHaveProperty("authorizationDigest", vector.authorizationDigest);
      if (vector.fingerprint) {
        compareFingerprint(vector.fingerprint);
        expect(verified).toHaveProperty("fingerprint.display", vector.fingerprint.display);
      }
      if (vector.state) compareState(vector.state);
    });
  }
});

const kinds = ["permit.grant", "permit.change", "permit.revoke"] as const;
const examples = new URL("../../../../../schemas/examples/byo/", import.meta.url);
describe("shared BYO payload schema fixtures", () => {
  for (const kind of kinds) {
    for (const status of ["valid", "invalid"]) {
      const dir = new URL("proposal." + kind + ".v1/" + status + "/", examples);
      for (const file of readdirSync(dir)) {
        it(kind + " " + status + " " + file, () => {
          const parse = () => parseProposalPayload(readFileSync(new URL(file, dir)), kind);
          if (status === "valid") expect(parse().kind).toBe(kind);
          else expect(parse).toThrow("payload-invalid");
        });
      }
    }
  }
});
