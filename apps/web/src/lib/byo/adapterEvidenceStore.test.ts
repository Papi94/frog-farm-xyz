import type { Address, Hex } from "viem";
import { describe, expect, it } from "vitest";
import { adapterEvidenceKey, readStoredAdapterRequests, storeAdapterRequest } from "./adapterEvidenceStore";
import { adapterEnable, client, now, owner, permitGrantFragment, sourcify, VAULT } from "./agentAdapterGrant.fixtures";
import { reviewProposalFragment } from "./proposal";

function memoryStorage() {
  const map = new Map<string, string>();
  return { getItem: (key: string) => map.get(key) ?? null, setItem: (key: string, value: string) => void map.set(key, value), map };
}

describe("adapter request evidence kept in this browser", () => {
  it("stores and reads verified adapter.enable requests per chain and vault, newest first, without duplicates", async () => {
    const storage = memoryStorage();
    const first = await adapterEnable({}, undefined, { nonce: 3n });
    const second = await adapterEnable({ purpose: "Lend idle USDC on Aave" }, undefined, { nonce: 4n });
    storeAdapterRequest(storage, 84532, VAULT, first);
    storeAdapterRequest(storage, 84532, VAULT, second);
    storeAdapterRequest(storage, 84532, VAULT, first);
    expect(readStoredAdapterRequests(storage, 84532, VAULT).map((wire) => wire.signature)).toEqual([first.signature, second.signature]);
    expect(readStoredAdapterRequests(storage, 84532, "0x00000000000000000000000000000000000ba018" as Address)).toEqual([]);
    expect(readStoredAdapterRequests(storage, 296, VAULT)).toEqual([]);
  });

  it("keeps at most 8 and reads malformed storage as empty", async () => {
    const storage = memoryStorage();
    for (let nonce = 1n; nonce <= 10n; nonce++) storeAdapterRequest(storage, 84532, VAULT, await adapterEnable({}, undefined, { nonce }));
    expect(readStoredAdapterRequests(storage, 84532, VAULT)).toHaveLength(8);
    storage.setItem(adapterEvidenceKey(84532, VAULT), "{not json");
    expect(readStoredAdapterRequests(storage, 84532, VAULT)).toEqual([]);
    storage.setItem(adapterEvidenceKey(84532, VAULT), JSON.stringify([{ schemaVersion: "1", proposal: { kind: "permit.grant" } }]));
    expect(readStoredAdapterRequests(storage, 84532, VAULT)).toEqual([]);
  });

  it("lets the grant review proceed from the stored link alone, with no indexer feed", async () => {
    const storage = memoryStorage();
    storeAdapterRequest(storage, 84532, VAULT, await adapterEnable());
    const result = await reviewProposalFragment(await permitGrantFragment(), {
      client: client() as never, chainId: 84532, vault: VAULT, account: owner.address, now,
      agentAdapters: { requests: readStoredAdapterRequests(storage, 84532, VAULT), fetchImpl: sourcify },
    });
    expect(result.risk).toBe("Dangerous");
    expect("agentAdapter" in result && result.agentAdapter?.routes[0]?.label).toBe("Supply via pool 0x8bAB…aE27");
  });

  it("never trusts a tampered stored entry: it is re-verified and counts as no evidence", async () => {
    const storage = memoryStorage();
    const tampered = await adapterEnable();
    tampered.signature = `${tampered.signature.slice(0, -6)}000000` as Hex;
    storage.setItem(adapterEvidenceKey(84532, VAULT), JSON.stringify([tampered]));
    const result = await reviewProposalFragment(await permitGrantFragment(), {
      client: client() as never, chainId: 84532, vault: VAULT, account: owner.address, now,
      agentAdapters: { requests: readStoredAdapterRequests(storage, 84532, VAULT), fetchImpl: sourcify },
    });
    expect(result).toMatchObject({ risk: "Blocked", code: "adapter-not-reviewed" });
  });
});
