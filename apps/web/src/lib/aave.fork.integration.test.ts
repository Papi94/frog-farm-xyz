/**
 * Rehearses the owner's half of the live Aave demo with the web's own review code against an Anvil fork of Base
 * Sepolia. Skipped unless FROGFARM_AAVE_FORK_RPC_URL points at such a fork:
 *
 *   anvil --fork-url https://sepolia.base.org --port 8547
 *   cd apps/web && FROGFARM_AAVE_FORK_RPC_URL=http://127.0.0.1:8547 pnpm exec vitest run src/lib/aave.fork.integration.test.ts
 *
 * Sequence: createVault → allow Aave USDC and aUSDC from the deposit form's plan → the agent's adapter.enable deep link
 * → the adapter card's review and setAdapter → the agent's permission request for the supply route → the grant review
 * with only the stored deep-link evidence → grant. Owner transactions use anvil_impersonateAccount; nothing is sent to
 * the real chain. Sourcify is read live.
 */
import {
  createPublicClient,
  createWalletClient,
  decodeEventLog,
  encodeAbiParameters,
  http,
  keccak256,
  parseEther,
  stringToBytes,
  zeroHash,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { baseSepolia } from "viem/chains";
import { describe, expect, it } from "vitest";
import { frogVaultAbi, frogVaultFactoryAbi } from "@/abi";
import { AAVE_SEPOLIA_AUSDC, AAVE_SEPOLIA_USDC, baseSepoliaConfig } from "@/config/chains";
import { buildAllowTokenCall } from "./allowToken";
import { readStoredAdapterRequests, storeAdapterRequest } from "./byo/adapterEvidenceStore";
import { ADAPTER_ENABLE_KIND, reviewAdapterProposal } from "./byo/adapterProposal";
import { decodeFragment, encodeFragmentBytes, type ProposalRequestWire } from "./byo/bundle";
import { reviewProposalFragment } from "./byo/proposal";
import { readProposalState, stateHash } from "./byo/stateHash";
import { byoTypedData } from "./byo/verify";

const rpcUrl = process.env.FROGFARM_AAVE_FORK_RPC_URL;
const OWNER = "0xE56F8aa50A51d126c059fD18A1Cb0b80d3BfFceF" as Address;
const ADAPTER = "0x53f83578d4cb189659d8ec6192879cc6a6f47736" as Address;
const POOL = "0x8bab6d1b75f19e9ed9fce8b9bd338844ff79ae27" as Address;
const SUPPLY = encodeAbiParameters([{ type: "uint8" }, { type: "address" }], [1, POOL]);
const WITHDRAW = encodeAbiParameters([{ type: "uint8" }, { type: "address" }], [2, POOL]);
// A throwaway agent operator derived at runtime; it exists only on the fork.
const operator = privateKeyToAccount(keccak256(stringToBytes("frog-farm aave fork rehearsal operator")));

describe.skipIf(!rpcUrl)("Aave demo owner path on a Base Sepolia fork", () => {
  const client = createPublicClient({ chain: baseSepolia, transport: http(rpcUrl) }) as PublicClient;
  const wallet = createWalletClient({ chain: baseSepolia, transport: http(rpcUrl) });
  const store = new Map<string, string>();
  const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };

  async function ownerSend(to: Address, data: Hex) {
    const hash = await wallet.sendTransaction({ account: OWNER, chain: baseSepolia, to, data });
    const receipt = await client.waitForTransactionReceipt({ hash });
    expect(receipt.status).toBe("success");
    return receipt;
  }

  async function signed(kind: string, payload: unknown, vault: Address, stateHashValue: Hex, nonce: bigint) {
    const block = await client.getBlock();
    const payloadBytes = new TextEncoder().encode(JSON.stringify(payload));
    const message = {
      vault, operator: operator.address.toLowerCase() as Address, proposer: operator.address.toLowerCase() as Address,
      nonce, issuedAt: block.timestamp - 30n, expiresAt: block.timestamp + 3600n, kind, payloadHash: keccak256(payloadBytes),
      playbookHash: zeroHash, basedOnBlock: block.number, stateHash: stateHashValue,
    };
    const signature = await operator.signTypedData(byoTypedData("AgentProposal", 84532, message) as Parameters<typeof operator.signTypedData>[0]);
    const wire: ProposalRequestWire = {
      schemaVersion: "1", chainId: 84532,
      proposal: Object.fromEntries(Object.entries(message).map(([k, v]) => [k, typeof v === "bigint" ? v.toString() : v])) as ProposalRequestWire["proposal"],
      payloadBase64: btoa(String.fromCharCode(...payloadBytes)), signature,
    };
    return { wire, fragment: encodeFragmentBytes(new TextEncoder().encode(JSON.stringify(wire))), now: block.timestamp };
  }

  it("creates a vault, allows the tokens, enables the adapter, and reviews the Aave grant with Careful defaults", async () => {
    await client.request({ method: "anvil_impersonateAccount" as never, params: [OWNER] as never });
    await client.request({ method: "anvil_setBalance" as never, params: [OWNER, `0x${parseEther("1").toString(16)}`] as never });

    // 1. createVault from the configured factory.
    const created = await wallet.writeContract({
      account: OWNER, chain: baseSepolia, address: baseSepoliaConfig.factory!, abi: frogVaultFactoryAbi, functionName: "createVault", args: [OWNER],
    });
    const receipt = await client.waitForTransactionReceipt({ hash: created });
    const event = receipt.logs.flatMap((log) => {
      try {
        return [decodeEventLog({ abi: frogVaultFactoryAbi, data: log.data, topics: log.topics })];
      } catch {
        return [];
      }
    }).find((decoded) => decoded.eventName === "VaultCreated");
    const vault = (event!.args as { vault: Address }).vault;
    // The app caches each owned vault's creation block when it discovers it; the origin check then reads that one block
    // instead of scanning the factory's history through the fork.
    (globalThis as { window?: unknown }).window = { localStorage: storage };
    storage.setItem(`frogfarm:origin-block:84532:${baseSepoliaConfig.factory!.toLowerCase()}:${vault.toLowerCase()}`, receipt.blockNumber.toString());

    // 2. Allow Aave USDC: the deposit form's plan, which also allows aUSDC.
    const allow = buildAllowTokenCall(baseSepoliaConfig, AAVE_SEPOLIA_USDC)!;
    expect(allow.companions.map((c) => c.token.address)).toEqual([AAVE_SEPOLIA_AUSDC]);
    await ownerSend(vault, allow.data);
    for (const token of [AAVE_SEPOLIA_USDC, AAVE_SEPOLIA_AUSDC]) {
      const cfg = await client.readContract({ address: vault, abi: frogVaultAbi, functionName: "getToken", args: [token] });
      expect(cfg).toMatchObject({ allowed: true, oracleCheckDisabled: false, maxSpreadBps: 100, maxStaleness: 90_000 });
    }

    // 3. The agent's adapter.enable deep link, reviewed by the adapter card's code.
    const code = await client.getCode({ address: ADAPTER });
    const enablePayload = {
      schemaVersion: "1", kind: ADAPTER_ENABLE_KIND, chainId: 84532, vault: vault.toLowerCase(), adapter: ADAPTER,
      codehash: keccak256(code!), sourceUrl: `https://repo.sourcify.dev/84532/${ADAPTER}`, routeEncoding: "custom",
      routeVectors: [SUPPLY, WITHDRAW],
      pairs: [{ tokenIn: AAVE_SEPOLIA_USDC, tokenOut: AAVE_SEPOLIA_AUSDC }, { tokenIn: AAVE_SEPOLIA_AUSDC, tokenOut: AAVE_SEPOLIA_USDC }],
      purpose: "Lend idle USDC on Aave and withdraw it back",
    };
    const enableState = stateHash({ grants: [], tokens: [], adapters: [{ adapter: ADAPTER, enabled: false }] });
    const enable = await signed(ADAPTER_ENABLE_KIND, enablePayload, vault, enableState, 1n);
    const card = await reviewAdapterProposal(decodeFragment(enable.fragment), {
      client, chainId: 84532, vault, account: OWNER, now: enable.now,
    });
    if (card.status !== "review") throw new Error(`adapter card blocked: ${card.code}`);
    expect(card.report.checks.map((c) => [c.id, c.status])).toEqual([
      ["code", "pass"], ["source", "pass"], ["proxy", "pass"], ["owner-functions", "pass"], ["swap-selector", "pass"], ["trade-test", "not-run"],
    ]);
    expect(card.report.tier).toBe("checks-passed");
    expect(card.stateChanged).toBe(false);
    expect(card.risk.pairs.map((p) => [p.priceCheck, p.spreadBps])).toEqual([["on", 200], ["on", 200]]);
    storeAdapterRequest(storage, { chainId: 84532, vault, nowSeconds: enable.now }, enable.wire);
    await ownerSend(vault, card.transaction!.data);
    expect(await client.readContract({ address: vault, abi: frogVaultAbi, functionName: "isAdapterEnabled", args: [ADAPTER] })).toBe(true);

    // 4. The agent's permission request for the supply route, reviewed with only the stored deep-link evidence.
    const block = await client.getBlock();
    const grant = {
      adapter: ADAPTER, tokenIn: AAVE_SEPOLIA_USDC.toLowerCase(), tokenOut: AAVE_SEPOLIA_AUSDC.toLowerCase(),
      maxAmountPerTrade: "10000000", totalBudget: "30000000", expiry: String(block.timestamp + 3n * 86_400n),
      maxExecutionsPerWindow: 4, windowSeconds: 21_600, routeHashes: [keccak256(SUPPLY)],
    };
    const grantPayload = { schemaVersion: "1", kind: "permit.grant", grant };
    const state = await readProposalState(client, vault, {
      kind: "permit.grant", grant: { ...grant, adapter: ADAPTER, tokenIn: AAVE_SEPOLIA_USDC, tokenOut: AAVE_SEPOLIA_AUSDC,
        maxAmountPerTrade: 10_000_000n, totalBudget: 30_000_000n, expiry: BigInt(grant.expiry), routeHashes: grant.routeHashes as Hex[] },
    }, block.number);
    const permit = await signed("permit.grant", grantPayload, vault, stateHash(state), 2n);
    const review = await reviewProposalFragment(permit.fragment, {
      client, chainId: 84532, vault, account: OWNER, now: permit.now,
      agentAdapters: { requests: readStoredAdapterRequests(storage, { chainId: 84532, vault, nowSeconds: permit.now }) },
    });
    if (review.risk === "Blocked") throw new Error(`grant review blocked: ${review.code}`);
    expect(review.risk).toBe("Dangerous");
    expect(review.stateChanged).toBe(false);
    expect(review.agentAdapter?.report.tier).toBe("checks-passed");
    expect(review.agentAdapter?.routes[0]?.label).toBe("Supply via pool 0x8bAB…aE27");
    // The agent asked for 10 per trade and 30 total, under Careful's 25 and 100, so those stand; the rate drops to 2 per 6 h.
    expect(review.grant).toMatchObject({ maxAmountPerTrade: 10_000_000n, totalBudget: 30_000_000n, maxExecutionsPerWindow: 2, windowSeconds: 21_600 });

    // 5. The owner signs the grant built by the review.
    const next = await client.readContract({ address: vault, abi: frogVaultAbi, functionName: "nextGrantId" });
    await ownerSend(vault, review.transaction.data);
    const onChain = await client.readContract({ address: vault, abi: frogVaultAbi, functionName: "getGrant", args: [next] });
    expect(onChain).toMatchObject({ operator: operator.address, adapter: expect.stringMatching(/^0x53f8/i), maxAmountPerTrade: 10_000_000n, totalBudget: 30_000_000n });
    expect(await client.readContract({ address: vault, abi: frogVaultAbi, functionName: "isRouteAllowed", args: [next, keccak256(SUPPLY)] })).toBe(true);
  }, 240_000);
});
