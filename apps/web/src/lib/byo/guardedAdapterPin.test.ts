import { describe, expect, it } from "vitest";
import type { Address, Hex } from "viem";
import { getChainConfig } from "@/config/chains";
import { resolveAssetsForPayload, formatByoGrantDetails } from "@/components/byo/byoView";
import { encodeSingleHop, routeHash } from "../route";
import type { GrantFields } from "./bundle";
import { grantSetup, pinnedDeployment } from "./risk";
import type { ProposalState } from "./stateHash";

// Base Sepolia's pinned contracts: deploy/chains.json and the signed agent manifest.
const PLAIN = "0x9a65dcb03d3e1fbf2d4608f35fb126d8d98171e1" as Address;
const GUARDED = "0x21f1e528b6e33041dc5c29975d981cdc58acd470" as Address;
const TUSDC = "0x3d69fdcfe14ba14b977efacd3472aabac75272c4" as Address;
const TWBTC = "0xa69ff65644c5c16de3b0295d6875f9e5ff7ef6b5" as Address;
const USDC_FEED = "0xd30e2101a97dcbaebcbc04f14c3f624e67a35165" as Address;
const BTC_FEED = "0x0fb99723aee6f420bead13e6bbb79b7e6f034298" as Address;
// keccak256(tUSDC | 500 | tWBTC), the route hash in deploy/OWNER-CALLS-guarded-adapter-84532.md and frogfarm-agent's
// manifest test.
const BUY_ROUTE_HASH = "0xa1ae01e88b2a4d815d9d011d107f789d23cfd133cd7c9904316862e0f77e671b" as Hex;

const config = getChainConfig(84532)!;
const deployment = pinnedDeployment(84532)!;

function grant(adapter: Address): GrantFields {
  return {
    adapter, tokenIn: TUSDC, tokenOut: TWBTC, maxAmountPerTrade: 10_000_000n, totalBudget: 30_000_000n,
    expiry: 1_796_500_000n, maxExecutionsPerWindow: 2, windowSeconds: 21_600, routeHashes: [BUY_ROUTE_HASH],
  };
}

function state(adapter: Address, enabled: boolean, oracleCheckDisabled = false): ProposalState {
  const token = (address: Address, feed: Address) =>
    ({ token: address, allowed: true, oracleCheckDisabled, feed, maxSpreadBps: 100, maxStaleness: 90_000 });
  return { grants: [], tokens: [token(TUSDC, USDC_FEED), token(TWBTC, BTC_FEED)], adapters: [{ adapter, enabled }] };
}

describe("pairing review of a grant through Base Sepolia's guarded adapter", () => {
  it("lists the guarded adapter in the signed manifest with the plain adapter's route encoding", () => {
    const pinned = deployment.adapters.map((a) => ({ address: a.address, name: a.name, tier: a.tier, routeEncoding: a.routeEncoding }));
    expect(pinned).toEqual([
      { address: PLAIN, name: "UniswapV3Adapter", tier: 0, routeEncoding: "uniswap-v3-path" },
      { address: GUARDED, name: "GuardedUniswapV3Adapter", tier: 0, routeEncoding: "uniswap-v3-path" },
    ]);
    expect(routeHash(encodeSingleHop(TUSDC, 500, TWBTC))).toBe(BUY_ROUTE_HASH);
    expect(config.guardedAdapters.map((g) => g.address.toLowerCase())).toContain(GUARDED);
  });

  it("accepts the grant, names the guarded adapter, and enables it only as owner setup", () => {
    const enabled = grantSetup(grant(GUARDED), state(GUARDED, true), config, deployment, false);
    expect(enabled).toMatchObject({ adapter: { name: "GuardedUniswapV3Adapter", address: GUARDED }, enableAdapter: false, priceBound: "vault-floor" });
    expect(grantSetup(grant(GUARDED), state(GUARDED, false), config, deployment, false)).toMatchObject({ risk: "Blocked", code: "adapter-disabled" });
    expect(grantSetup(grant(GUARDED), state(GUARDED, false), config, deployment, true)).toMatchObject({ enableAdapter: true });
  });

  it("bounds the price by the guard's TWAP floor with the Chainlink check off, and the plain adapter by nothing", () => {
    expect(grantSetup(grant(GUARDED), state(GUARDED, true, true), config, deployment, false)).toMatchObject({ priceBound: "guard-twap" });
    expect(grantSetup(grant(PLAIN), state(PLAIN, true, true), config, deployment, false)).toMatchObject({ priceBound: "unbounded" });
  });

  it("still refuses an adapter the manifest does not list, and a route it does not review", () => {
    const unknown = "0x00000000000000000000000000000000000ada99" as Address;
    expect(grantSetup(grant(unknown), state(unknown, true), config, deployment, false)).toMatchObject({ risk: "Blocked", code: "adapter-not-reviewed" });
    const otherRoute = { ...grant(GUARDED), routeHashes: [routeHash(`${TUSDC}0001f4${TWBTC.slice(2)}00` as Hex)] };
    expect(grantSetup(otherRoute, state(GUARDED, true), config, deployment, false)).toMatchObject({ risk: "Blocked", code: "route-not-reviewed" });
  });

  it("shows the guarded adapter's name on the review card", () => {
    const payload = { kind: "permit.grant" as const, grant: grant(GUARDED) };
    const assets = resolveAssetsForPayload(84532, payload);
    expect(assets?.adapter).toEqual({ name: "GuardedUniswapV3Adapter", address: GUARDED });
    expect(formatByoGrantDetails(payload.grant, assets).adapterName).toBe("GuardedUniswapV3Adapter");
  });
});
