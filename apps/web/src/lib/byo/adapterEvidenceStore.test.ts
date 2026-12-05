import type { Address, Hex } from "viem";
import { describe, expect, it } from "vitest";
import {
  adapterEvidenceKey,
  readStoredAdapterRequests,
  storeAdapterRequest,
  storeVerifiedAdapterLink,
  type EvidenceScope,
} from "./adapterEvidenceStore";
import { ADAPTER, adapterEnable, bytesOf, client, now, owner, permitGrantFragment, sourcify, VAULT } from "./agentAdapterGrant.fixtures";
import { decodeFragment, encodeFragmentBytes } from "./bundle";
import { reviewProposalFragment } from "./proposal";

const OTHER_VAULT = "0x00000000000000000000000000000000000ba018" as Address;
const scope: EvidenceScope = { chainId: 84532, vault: VAULT, nowSeconds: now };

function memoryStorage() {
  const map = new Map<string, string>();
  return { getItem: (key: string) => map.get(key) ?? null, setItem: (key: string, value: string) => void map.set(key, value) };
}

async function grantReviewWith(storage: ReturnType<typeof memoryStorage>) {
  return reviewProposalFragment(await permitGrantFragment(), {
    client: client() as never, chainId: 84532, vault: VAULT, account: owner.address, now,
    agentAdapters: { requests: readStoredAdapterRequests(storage, scope), fetchImpl: sourcify },
  });
}

describe("adapter request evidence kept in this browser", () => {
  it("writes, reads and reviews the inbox's own write path: the exact bytes of the agent's adapter link", async () => {
    const storage = memoryStorage();
    const link = encodeFragmentBytes(bytesOf(await adapterEnable()));
    storeVerifiedAdapterLink(storage, scope, decodeFragment(link));
    expect(readStoredAdapterRequests(storage, scope)).toHaveLength(1);
    const result = await grantReviewWith(storage);
    expect(result.risk).toBe("Dangerous");
    expect("agentAdapter" in result && result.agentAdapter?.routes).toHaveLength(1);
  });

  it("keeps the newest distinct requests, at most 8, and reads malformed storage as empty", async () => {
    const storage = memoryStorage();
    for (let nonce = 1n; nonce <= 10n; nonce++) storeAdapterRequest(storage, scope, await adapterEnable({}, undefined, { nonce }));
    const kept = readStoredAdapterRequests(storage, scope);
    expect(kept).toHaveLength(8);
    expect(kept[0]!.proposal.nonce).toBe("10");
    storage.setItem(adapterEvidenceKey(84532, VAULT), "{not json");
    expect(readStoredAdapterRequests(storage, scope)).toEqual([]);
  });

  it("drops a valid request copied under another vault's key, on read and on write", async () => {
    const storage = memoryStorage();
    const request = await adapterEnable();
    storage.setItem(adapterEvidenceKey(84532, OTHER_VAULT), JSON.stringify([request]));
    expect(readStoredAdapterRequests(storage, { ...scope, vault: OTHER_VAULT })).toEqual([]);
    storeAdapterRequest(storage, { ...scope, vault: OTHER_VAULT }, request);
    expect(storage.getItem(adapterEvidenceKey(84532, OTHER_VAULT))).toBe(JSON.stringify([request]));
    expect(readStoredAdapterRequests(storage, { ...scope, vault: OTHER_VAULT })).toEqual([]);
  });

  it("drops a request copied under another chain's key, or relabelled with another chain", async () => {
    const storage = memoryStorage();
    const request = await adapterEnable();
    storage.setItem(adapterEvidenceKey(296, VAULT), JSON.stringify([request]));
    expect(readStoredAdapterRequests(storage, { ...scope, chainId: 296 })).toEqual([]);
    const relabelled = { ...request, chainId: 296 };
    storage.setItem(adapterEvidenceKey(296, VAULT), JSON.stringify([relabelled]));
    expect(readStoredAdapterRequests(storage, { ...scope, chainId: 296 })).toEqual([]);
  });

  it("drops an expired request on read and refuses to write one", async () => {
    const storage = memoryStorage();
    const request = await adapterEnable();
    storeAdapterRequest(storage, scope, request);
    const after = { ...scope, nowSeconds: BigInt(request.proposal.expiresAt) + 1n };
    expect(readStoredAdapterRequests(storage, after)).toEqual([]);
    const fresh = memoryStorage();
    storeAdapterRequest(fresh, after, request);
    expect(readStoredAdapterRequests(fresh, scope)).toEqual([]);
  });

  it("drops a request whose payload no longer matches its signed hash, and filters by adapter", async () => {
    const storage = memoryStorage();
    const request = await adapterEnable();
    const swapped = { ...request, payloadBase64: (await adapterEnable({ purpose: "Something else" })).payloadBase64 };
    storage.setItem(adapterEvidenceKey(84532, VAULT), JSON.stringify([swapped, request]));
    expect(readStoredAdapterRequests(storage, scope)).toEqual([request]);
    expect(readStoredAdapterRequests(storage, { ...scope, adapter: ADAPTER })).toEqual([request]);
    expect(readStoredAdapterRequests(storage, { ...scope, adapter: OTHER_VAULT })).toEqual([]);
  });

  it("never trusts a stored entry with a bad signature: the grant review re-verifies it and refuses", async () => {
    const storage = memoryStorage();
    const tampered = await adapterEnable();
    tampered.signature = `${tampered.signature.slice(0, -6)}000000` as Hex;
    storage.setItem(adapterEvidenceKey(84532, VAULT), JSON.stringify([tampered]));
    expect(await grantReviewWith(storage)).toMatchObject({ risk: "Blocked", code: "adapter-not-reviewed" });
  });
});
