import { describe, expect, it } from "vitest";
import { recoverMessageAddress, type Address, type Hex } from "viem";
import vectors from "../../../../../schemas/auth/siwe-vectors.json";
import { buildSiweMessage, siweMessageFor, type SiweFields } from "./siwe";

describe("EIP-4361 message builder", () => {
  it("matches the shared vectors the indexer parses", () => {
    for (const v of vectors.build) {
      const input = v.input as SiweFields;
      expect(buildSiweMessage({ ...input, address: input.address.toLowerCase() as Address }), v.name).toBe(v.message);
    }
  });

  it("builds the message for the page origin from the indexer's nonce grant", () => {
    const [prod, local] = vectors.build;
    const grant = (input: SiweFields) => ({
      nonce: input.nonce, chainId: input.chainId, issuedAt: input.issuedAt, expirationTime: input.expirationTime,
      nonceExpiresAt: input.issuedAt, statement: input.statement,
    });
    expect(siweMessageFor("https://frogfarm.xyz", prod.input.address as Address, grant(prod.input as SiweFields))).toBe(prod.message);
    expect(siweMessageFor("http://localhost:3000", local.input.address as Address, grant(local.input as SiweFields))).toBe(local.message);
  });

  it("recovers the signed vectors the indexer recovers", async () => {
    for (const v of vectors.signed) {
      await expect(recoverMessageAddress({ message: v.message, signature: v.signature as Hex }), v.name).resolves.toBe(v.address);
    }
  });

  it("refuses fields the indexer would refuse, before asking the wallet", () => {
    const base = vectors.build[0].input as SiweFields;
    for (const bad of [
      { statement: "two\nlines" }, { statement: 'a "quote"' }, { domain: "frogfarm.xyz/path" }, { uri: "/relative" },
      { chainId: 0 }, { nonce: "short" }, { nonce: "has-dash-1234" }, { issuedAt: "2026-12-05 10:00:00" },
      { expirationTime: "tomorrow" }, { address: "0x1234" as Address },
    ]) {
      expect(() => buildSiweMessage({ ...base, ...bad }), JSON.stringify(bad)).toThrow();
    }
    expect(() => siweMessageFor("ftp://frogfarm.xyz", base.address, { ...base, nonceExpiresAt: base.issuedAt })).toThrow();
  });
});
