import { decodeFunctionData, encodeAbiParameters, keccak256, type Address, type Hex } from "viem";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { InboxView } from "@/screens/InboxScreen";
import { frogVaultAbi } from "@/abi";
import { baseConfig } from "@/config/chains";
import { PROXY_SLOTS } from "../adapterChecks";
import type { IndexedAdapter } from "../enabledAdapters";
import {
  agentAdapterGrantSetup, agentExpiryCap, AGENT_ADAPTER_MAX_TERM, changedDefaults, reviewedLimits, type AgentAdapterContext,
} from "./agentAdapterGrant";
import {
  ADAPTER, adapterEnable, CHAIN, client, CODEHASH, config, context, dispatcher, GRANT, now, operator, otherOperator, owner,
  permitGrantFragment, sourcify, SUPPLY_ROUTE, VAULT, WITHDRAW_ROUTE, type ClientOptions,
} from "./agentAdapterGrant.fixtures";
import { reviewProposalFragment } from "./proposal";

async function setup(options: ClientOptions = {}, agent?: AgentAdapterContext, grant = GRANT, chain = config) {
  return agentAdapterGrantSetup(grant, {
    client: client(options) as never, chainId: chain.id, vault: VAULT, operator: operator.address.toLowerCase() as Address,
    config: chain, agent: agent ?? await context(), adapterEnabled: options.enabled ?? true,
  }, { blockNumber: 100n, timestamp: now });
}

const code = (result: Awaited<ReturnType<typeof setup>>) => ("risk" in result ? result.code : "accepted");

describe("grants naming an agent-built adapter: gates", () => {
  it("accepts the Aave supply grant when every gate holds", async () => {
    const result = await setup();
    if ("risk" in result) throw new Error(result.code);
    expect(result.agentAdapter.report.tier).toBe("checks-passed");
    expect(result.agentAdapter.routes).toEqual([
      { bytes: SUPPLY_ROUTE, hash: keccak256(SUPPLY_ROUTE), label: "Supply via pool 0x8bAB…aE27" },
    ]);
    expect(result.agentAdapter.defaults).toMatchObject({
      maxAmountPerTrade: 25_000_000n, totalBudget: 100_000_000n, maxExecutionsPerWindow: 2, windowSeconds: 21_600,
      expiry: agentExpiryCap(now),
    });
    expect(result.agentAdapter.expiryCap - now).toBeLessThanOrEqual(AGENT_ADAPTER_MAX_TERM);
    expect(result.input).toEqual({ symbol: "USDC", decimals: 6 });
    expect(result.agentAdapter.risk.pairs[0]).toMatchObject({ spreadBps: 200, priceCheck: "on" });
  });

  it("refuses on a mainnet, whatever the evidence", async () => {
    expect(code(await setup({}, undefined, GRANT, baseConfig))).toBe("adapter-not-reviewed");
    expect(code(await setup({}, undefined, GRANT, { ...config, id: 295 }))).toBe("adapter-not-reviewed");
    expect(code(await setup({}, undefined, GRANT, { ...config, testnet: false }))).toBe("adapter-not-reviewed");
  });

  it("refuses without a signed adapter.enable request from this operator", async () => {
    expect(code(await setup({}, { requests: [], fetchImpl: sourcify }))).toBe("adapter-not-reviewed");
    expect(code(await setup({}, { requests: [await adapterEnable({}, otherOperator)], fetchImpl: sourcify }))).toBe("adapter-not-reviewed");
    const tampered = await adapterEnable();
    tampered.signature = (tampered.signature.slice(0, -4) + "0000") as Hex;
    expect(code(await setup({}, { requests: [tampered], fetchImpl: sourcify }))).toBe("adapter-not-reviewed");
  });

  it("refuses a request that names the operator but was signed by another key", async () => {
    const forged = await adapterEnable({}, otherOperator, { claimedOperator: operator.address });
    expect(code(await setup({}, { requests: [forged], fetchImpl: sourcify }))).toBe("adapter-not-reviewed");
  });

  it("uses only the newest signed request for the adapter", async () => {
    const older = await adapterEnable({}, operator, { nonce: 3n });
    const newer = await adapterEnable({ routeVectors: [WITHDRAW_ROUTE] }, operator, { nonce: 5n });
    // The supply route was withdrawn by the newer request, in either order in the feed.
    expect(code(await setup({}, { requests: [older, newer], fetchImpl: sourcify }))).toBe("route-not-reviewed");
    expect(code(await setup({}, { requests: [newer, older], fetchImpl: sourcify }))).toBe("route-not-reviewed");
    const withdraw = { ...GRANT, tokenIn: GRANT.tokenOut, tokenOut: GRANT.tokenIn, routeHashes: [keccak256(WITHDRAW_ROUTE)] };
    expect(code(await setup({}, { requests: [older, newer], fetchImpl: sourcify }, withdraw))).toBe("accepted");
  });

  it("refuses when no fresh input price can set Careful caps, never falling back to the request", async () => {
    expect(code(await setup({ priceAge: 200_000n }))).toBe("agent-adapter-price");
  });

  it("refuses a token with no feed age limit", async () => {
    expect(code(await setup({ token: { maxStaleness: 0 } }))).toBe("oracle-policy");
  });

  it("refuses a disabled adapter", async () => {
    expect(code(await setup({ enabled: false }))).toBe("agent-adapter-disabled");
  });

  it("refuses a changed codehash, from the indexer flag or the live code", async () => {
    const changed: IndexedAdapter[] = [{ adapter: ADAPTER, enabled: true, codehash: CODEHASH, status: "adapter-changed" }];
    expect(code(await setup({}, await context({ indexed: changed })))).toBe("agent-adapter-changed");
    expect(code(await setup({ code: dispatcher("SUPPLY()", "pool()") }))).toBe("agent-adapter-changed");
    const recorded: IndexedAdapter[] = [{ adapter: ADAPTER, enabled: true, codehash: keccak256("0x01"), status: "ok" }];
    expect(code(await setup({}, await context({ indexed: recorded })))).toBe("agent-adapter-changed");
  });

  it("refuses an adapter that no longer passes checks a to e, or whose checks could not finish", async () => {
    expect(code(await setup({ slot: { [PROXY_SLOTS.implementation]: `0x${"00".repeat(12)}${"11".repeat(20)}` } }))).toBe("agent-adapter-checks");
    const offline = await context({ fetchImpl: async () => { throw new TypeError("offline"); } });
    expect(code(await setup({}, offline))).toBe("agent-adapter-checks");
  });

  it("refuses routes outside the agent's signed route bytes", async () => {
    const other = encodeAbiParameters([{ type: "uint8" }, { type: "address" }], [1, ADAPTER]);
    expect(code(await setup({}, undefined, { ...GRANT, routeHashes: [keccak256(other)] }))).toBe("route-not-reviewed");
    const noVectors = { requests: [await adapterEnable({ routeEncoding: "uniswap-v3-path", routeVectors: undefined })], fetchImpl: sourcify };
    expect(code(await setup({}, noVectors))).toBe("route-not-reviewed");
  });

  it("refuses an oracle opt-out, a wide spread, or tokens the vault has not set up", async () => {
    expect(code(await setup({ token: { oracleCheckDisabled: true } }))).toBe("oracle-policy");
    expect(code(await setup({ token: { maxSpreadBps: 150 } }))).toBe("oracle-policy");
    expect(code(await setup({ token: { allowed: false } }))).toBe("token-not-reviewed");
  });
});

describe("permission request review with an agent-built adapter", () => {
  async function review(agent?: AgentAdapterContext, options: ClientOptions = {}, limits?: Parameters<typeof reviewProposalFragment>[2]) {
    return reviewProposalFragment(await permitGrantFragment(), {
      client: client(options) as never, chainId: CHAIN, vault: VAULT, account: owner.address, now, agentAdapters: agent,
    }, limits);
  }

  it("still refuses an unreviewed adapter without the agent evidence, exactly as before", async () => {
    expect(await review(undefined)).toMatchObject({ risk: "Blocked", code: "adapter-not-reviewed" });
  });

  it("builds one grant with Careful caps and a 7 day end, reviewed as Dangerous", async () => {
    const result = await review(await context());
    if (result.risk === "Blocked") throw new Error(result.code);
    expect(result.risk).toBe("Dangerous");
    expect(result.priceBound).toBe("vault-floor");
    expect(result.stateChanged).toBe(false);
    expect(result.agentAdapter?.routes[0]?.label).toBe("Supply via pool 0x8bAB…aE27");
    const outer = decodeFunctionData({ abi: frogVaultAbi, data: result.transaction.data });
    expect(outer.functionName).toBe("multicall");
    const inner = (outer.args![0] as Hex[]).map((data) => decodeFunctionData({ abi: frogVaultAbi, data }));
    // Only the grant: an agent-built adapter never brings token or adapter setup with it.
    expect(inner.map((call) => call.functionName)).toEqual(["grant"]);
    const [params] = inner[0]!.args![0] as readonly { maxAmountPerTrade: bigint; totalBudget: bigint; expiry: bigint; maxExecutionsPerWindow: number; adapter: Address }[];
    expect(params).toMatchObject({ maxAmountPerTrade: 25_000_000n, totalBudget: 100_000_000n, expiry: agentExpiryCap(now), maxExecutionsPerWindow: 2 });
  });

  it("lets the owner choose limits up to the request, keeps Careful defaults for the rest, and never ends beyond 7 days", async () => {
    const result = await review(await context(), {}, { maxAmountPerTrade: 40_000_000n, expiry: now + 20n * 86_400n });
    if (result.risk === "Blocked") throw new Error(result.code);
    expect(result.grant?.maxAmountPerTrade).toBe(40_000_000n);
    expect(result.grant?.expiry).toBe(agentExpiryCap(now));
    // Fields the owner left out keep the Careful defaults, not the agent's 500 USDC and 4 per hour.
    expect(result.grant?.totalBudget).toBe(100_000_000n);
    expect(result.grant?.maxExecutionsPerWindow).toBe(2);
    expect(result.grant?.windowSeconds).toBe(21_600);
  });

  it.each([
    ["a request above Careful, so both caps drop to 25 and 100", {}, 25_000_000n, 100_000_000n],
    ["the demo's 10 and 30 request, under Careful, so only the rate changes", { maxAmountPerTrade: "10000000", totalBudget: "30000000" }, 10_000_000n, 30_000_000n],
  ])("signs exactly the reviewed grant on the pre-sign re-check: %s", async (_, request, cap, budget) => {
    const fragment = await permitGrantFragment(request);
    const ctx = async () => ({ client: client() as never, chainId: CHAIN, vault: VAULT, account: owner.address, now, agentAdapters: await context() });
    const reviewed = await reviewProposalFragment(fragment, await ctx());
    if (reviewed.risk === "Blocked") throw new Error(reviewed.code);
    expect(reviewed.grant).toMatchObject({ maxAmountPerTrade: cap, totalBudget: budget, maxExecutionsPerWindow: 2, windowSeconds: 21_600 });
    // The real changed set the inbox shows, and the full reviewed limits it re-checks with.
    const requested = reviewed.verified.payload.kind === "permit.revoke" ? undefined : reviewed.verified.payload.grant;
    const changed = changedDefaults(reviewed.agentAdapter!.defaults, requested!);
    if (cap === 25_000_000n) expect(changed).toMatchObject({ maxAmountPerTrade: cap, totalBudget: budget });
    for (const limits of [reviewedLimits(reviewed.grant!), changed]) {
      const signed = await reviewProposalFragment(fragment, await ctx(), limits);
      if (signed.risk === "Blocked") throw new Error(signed.code);
      expect(signed.transaction.data).toBe(reviewed.transaction.data);
      expect(signed.grant).toEqual(reviewed.grant);
    }
  });

  it("keeps a manifest adapter on the existing path even with agent evidence present", async () => {
    const manifestAdapter = "0x9a65dcb03d3e1fbf2d4608f35fb126d8d98171e1";
    const result = await reviewProposalFragment(await permitGrantFragment({ adapter: manifestAdapter }), {
      client: client() as never, chainId: CHAIN, vault: VAULT, account: owner.address, now, agentAdapters: await context(),
    });
    // The existing manifest path refuses the Aave route for this adapter; the agent path is never entered.
    expect(result).toMatchObject({ risk: "Blocked", code: "route-not-reviewed" });
    expect("agentAdapter" in result && result.agentAdapter).toBeFalsy();
  });

  it("refuses a disabled adapter and a changed codehash in the full review", async () => {
    expect(await review(await context(), { enabled: false })).toMatchObject({ risk: "Blocked", code: "agent-adapter-disabled" });
    const changed: IndexedAdapter[] = [{ adapter: ADAPTER, enabled: true, codehash: CODEHASH, status: "adapter-changed" }];
    expect(await review(await context({ indexed: changed }))).toMatchObject({ risk: "Blocked", code: "agent-adapter-changed" });
  });

  it("keeps an oracle opt-out refused", async () => {
    expect(await review(await context(), { token: { oracleCheckDisabled: true } })).toMatchObject({ risk: "Blocked", code: "oracle-policy" });
  });
});


describe("inbox card for a permission naming an agent-built adapter", () => {
  it("shows the tier badge, the risk line, the exact routes and the typed confirmation", async () => {
    const result = await reviewProposalFragment(await permitGrantFragment(), {
      client: client() as never, chainId: CHAIN, vault: VAULT, account: owner.address, now, agentAdapters: await context(),
    });
    if (result.risk === "Blocked") throw new Error(result.code);
    const html = renderToStaticMarkup(
      createElement(InboxView, {
        config,
        account: owner.address,
        canSign: true,
        fragmentInput: "",
        onFragmentSubmit: () => {},
        loading: false,
        review: {
          kind: "ready", verified: result.verified, risk: result.risk, priceBound: result.priceBound,
          stateChanged: result.stateChanged, blockNumber: result.blockNumber, transaction: result.transaction,
          effectiveGrant: result.grant, assets: result.assets, tightened: result.agentAdapter?.defaults, nowSeconds: now,
          agentAdapter: result.agentAdapter,
        },
        txState: { status: "idle" },
        txCancelled: false,
        onApplyTightening: () => {},
        onSign: () => {},
        onDismiss: () => {},
        onUndoDismiss: () => {},
      }),
    );
    expect(html).toContain("data-agent-adapter-grant");
    expect(html).toContain("Not reviewed · checks passed");
    expect(html).toContain("It can keep up to about 2% of every trade, at most 100 USDC in total. It can never withdraw.");
    expect(html).toContain("Supply via pool 0x8bAB…aE27");
    expect(html).toContain(keccak256(SUPPLY_ROUTE));
    expect(html).toContain("Route 1 bytes");
    expect(html).toContain("Dangerous");
    expect(html).toContain('placeholder="I understand"');
    expect(html).toContain("Frog Farm has not reviewed this adapter.");
    expect(html).toContain("Type I understand to let your agent trade through this adapter");
    expect(html).toContain("You can raise them up to what your agent asked for, and the end never goes past 7 days.");
    expect(html).not.toContain("you can only lower them");
    expect(html).toContain("Type I understand above to use this adapter.");
  });
});
