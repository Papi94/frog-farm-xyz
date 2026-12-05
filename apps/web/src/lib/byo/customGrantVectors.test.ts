import { decodeFunctionData, keccak256, type Address, type Hex } from "viem";
import { describe, expect, it } from "vitest";
import vectors from "../../../../../schemas/byo/custom-grant-vectors.json";
import { frogVaultAbi } from "@/abi";
import { verifyAdapterProposalRequest } from "./adapterProposal";
import {
  ADAPTER, CHAIN, CODEHASH, SUPPLY_ROUTE, VAULT, WITHDRAW_ROUTE, adapterEnable, client, now, operator, owner, sourcify,
} from "./agentAdapterGrant.fixtures";
import { decodeFragment, encodeFragmentBytes, type ProposalRequestWire } from "./bundle";
import { reviewProposalFragment } from "./proposal";
import { verifyProposalRequest } from "./verify";

/**
 * schemas/byo/custom-grant-vectors.json: Go-signed requests in the shape frogfarm-agent builds (propose_adapter, then
 * propose_permission permit.grant through the agent-built adapter). The browser verifies them and runs its full grant
 * review on these exact bytes, with the same mock chain as the agent-built adapter fixtures.
 */
const byName = Object.fromEntries(vectors.cases.map((c) => [c.name, c]));
const wire = (json: string) => JSON.parse(json) as ProposalRequestWire;
const fragment = (json: string) => encodeFragmentBytes(new TextEncoder().encode(json));

describe("custom-adapter grant vectors shared with Go", () => {
  it("use the fixtures' chain, vault, operator, adapter, code and routes", () => {
    expect(vectors.chainId).toBe(CHAIN);
    expect(vectors.vault).toBe(VAULT);
    expect(vectors.adapter).toBe(ADAPTER);
    expect(vectors.operator).toBe(operator.address.toLowerCase());
    expect(vectors.codehash).toBe(CODEHASH);
    expect(keccak256(vectors.code as Hex)).toBe(CODEHASH);
    expect(vectors.routes).toEqual({ supply: SUPPLY_ROUTE, withdraw: WITHDRAW_ROUTE });
    expect(vectors.now).toBe(Number(now));
  });

  it("verifies the operator-signed adapter.enable and both permit.grant requests", async () => {
    const enable = byName["adapter-enable"]!;
    const verified = await verifyAdapterProposalRequest(new TextEncoder().encode(enable.bundleJSON), CHAIN);
    expect(verified.digest).toBe(enable.digest);
    expect(verified.proposal.proposer).toBe(verified.proposal.operator);
    for (const name of ["permit-grant-supply", "permit-grant-withdraw"]) {
      const c = byName[name]!;
      const v = await verifyProposalRequest(decodeFragment(fragment(c.bundleJSON)), CHAIN);
      expect(v.digest).toBe(c.digest);
      expect(v.payload.kind).toBe("permit.grant");
      expect(v.proposal.proposer).toBe(v.proposal.operator);
      expect(v.proposal.stateHash).toBe(c.state!.stateHash);
    }
  });

  for (const [name, route] of [["permit-grant-supply", SUPPLY_ROUTE], ["permit-grant-withdraw", WITHDRAW_ROUTE]] as const) {
    it(`${name}: the owner's review accepts it as one new grant for the operator, tightened to Careful caps`, async () => {
      const c = byName[name]!;
      const result = await reviewProposalFragment(fragment(c.bundleJSON), {
        client: client() as never, chainId: CHAIN, vault: VAULT, account: owner.address, now,
        agentAdapters: { requests: [wire(byName["adapter-enable"]!.bundleJSON)], fetchImpl: sourcify },
      });
      if (result.risk === "Blocked") throw new Error(result.code);
      expect(result.risk).toBe("Dangerous");
      expect(result.stateChanged).toBe(false);
      const outer = decodeFunctionData({ abi: frogVaultAbi, data: result.transaction.data });
      expect(outer.functionName).toBe("multicall");
      const inner = (outer.args![0] as Hex[]).map((data) => decodeFunctionData({ abi: frogVaultAbi, data }));
      // A permit.grant never revokes or replaces a grant, and never brings token or adapter setup with it.
      expect(inner.map((call) => call.functionName)).toEqual(["grant"]);
      const [params] = inner[0]!.args![0] as readonly {
        operator: Address; adapter: Address; maxAmountPerTrade: bigint; totalBudget: bigint; expiry: bigint; routeHashes: readonly Hex[];
      }[];
      expect(params!.operator.toLowerCase()).toBe(vectors.operator);
      expect(params!.adapter.toLowerCase()).toBe(ADAPTER);
      expect(params!.routeHashes).toEqual([keccak256(route)]);
      // The agent's own numbers are within the Careful caps, so they stand; nothing is widened.
      expect(params!.maxAmountPerTrade).toBe(10_000_000n);
      expect(params!.totalBudget).toBe(30_000_000n);
      expect(params!.expiry).toBeLessThanOrEqual(now + 7n * 86_400n);
    });
  }

  it("refuses the grant without the adapter.enable evidence, or with evidence for other routes", async () => {
    const c = byName["permit-grant-withdraw"]!;
    const base = { client: client() as never, chainId: CHAIN, vault: VAULT, account: owner.address, now };
    expect(await reviewProposalFragment(fragment(c.bundleJSON), base)).toMatchObject({ risk: "Blocked", code: "adapter-not-reviewed" });
    // A newer adapter.enable from the same operator that lists only the supply route: the withdraw route is not reviewed.
    const supplyOnly = await adapterEnable({ routeVectors: [SUPPLY_ROUTE] }, operator, { nonce: 9n });
    expect(await reviewProposalFragment(fragment(c.bundleJSON), {
      ...base, agentAdapters: { requests: [wire(byName["adapter-enable"]!.bundleJSON), supplyOnly], fetchImpl: sourcify },
    })).toMatchObject({ risk: "Blocked", code: "route-not-reviewed" });
  });
});
