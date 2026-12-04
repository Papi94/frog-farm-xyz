import { describe, expect, it } from "vitest";
import { type Address } from "viem";
import manifest from "../../../public/agents/v1/manifest.json";
import { getChainConfig, type ChainConfig } from "@/config/chains";
import { grantSetup, pinnedDeployment } from "./risk";
import type { ProposalState } from "./stateHash";

const deployment = pinnedDeployment(296)!;
const pinned = manifest.chains["296"];
const adapter = pinned.adapters[0].address as Address;
const stable = pinned.tokens.tUSDC;
const asset = pinned.tokens.tWBTC;
const testnet = getChainConfig(296)!;

function state(oracleOff: boolean): ProposalState {
  const token = (t: typeof stable, off: boolean) => ({ token: t.address as Address, allowed: true, oracleCheckDisabled: off,
    feed: t.feed as Address, maxSpreadBps: t.maxSpreadBps ?? 100, maxStaleness: t.maxStaleness ?? 90000 });
  return { tokens: [token(stable, false), token(asset, oracleOff)], adapters: [{ adapter, enabled: true }], grants: [] } as unknown as ProposalState;
}

const grant = { adapter, tokenIn: stable.address as Address, tokenOut: asset.address as Address,
  routeHashes: [] as `0x${string}`[] } as unknown as Parameters<typeof grantSetup>[0];

describe("unbounded-price in proposal review", () => {
  const withRoutes = (config: ChainConfig) => config;
  it("blocks a price-check-off grant through a plain adapter on a mainnet, allows a guarded one", () => {
    const mainnet = { ...testnet, id: 8453 } as ChainConfig;
    expect(grantSetup(grant, state(true), withRoutes(mainnet), deployment, true)).toEqual({ risk: "Blocked", code: "unbounded-price" });
    const guarded = { ...mainnet, guardedAdapters: [{ address: adapter, oracleRequired: false }] } as ChainConfig;
    expect(grantSetup(grant, state(true), guarded, deployment, true)).toMatchObject({ priceBound: "guard-twap" });
  });
  it("blocks a price-check-off grant through a production-profile guard on every chain, but not a checked one", () => {
    for (const id of [296, 8453]) {
      const production = { ...testnet, id, guardedAdapters: [{ address: adapter, oracleRequired: true }] } as ChainConfig;
      expect(grantSetup(grant, state(true), production, deployment, true)).toEqual({ risk: "Blocked", code: "oracle-check-required" });
      expect(grantSetup(grant, state(false), production, deployment, true)).toMatchObject({ priceBound: "vault-floor" });
    }
  });
  it("allows it on a testnet with priceBound unbounded, and checked tokens are bounded by the vault floor", () => {
    expect(grantSetup(grant, state(true), testnet, deployment, true)).toMatchObject({ priceBound: "unbounded" });
    expect(grantSetup(grant, state(false), testnet, deployment, true)).toMatchObject({ priceBound: "vault-floor" });
  });
});
