import { decodeFunctionData, getAddress, type Address, type Hex } from "viem";
import { describe, expect, it } from "vitest";
import { frogVaultAbi } from "@/abi";
import { AAVE_SEPOLIA_AUSDC, AAVE_SEPOLIA_USDC, baseSepoliaConfig } from "@/config/chains";
import { getHireRegistry } from "@/config/hireRegistry";
import { adapterLabel, UNLISTED_ADAPTER_LABEL } from "./adapters";
import { buildAllowTokenCall, decodeAllowTokenCall } from "./allowToken";
import { disallowedRoute } from "./breakIt";
import type { GrantView } from "./chainReads";
import { testnetTrackedTokens } from "./walletFunds";

const AAVE = [AAVE_SEPOLIA_USDC, AAVE_SEPOLIA_AUSDC].map((a) => a.toLowerCase());
// examples/adapters/aave-v3-supply/OWNER-CALLS.md, step 1.
const OWNER_CALLS_STEP_1 =
  "0x98760ad400000000000000000000000000000000000000000000000000000000000000200000000000000000000000000000000000000000000000000000000000000002000000000000000000000000ba50cd2a20f6da35d788639e581bca8d0b5d4d5f00000000000000000000000000000000000000000000000000000000000000010000000000000000000000000000000000000000000000000000000000000000000000000000000000000000d30e2101a97dcbaebcbc04f14c3f624e67a3516500000000000000000000000000000000000000000000000000000000000000640000000000000000000000000000000000000000000000000000000000015f9000000000000000000000000010f1a9d11cdf50041f3f8cb7191cbe2f31750acc00000000000000000000000000000000000000000000000000000000000000010000000000000000000000000000000000000000000000000000000000000000000000000000000000000000d30e2101a97dcbaebcbc04f14c3f624e67a3516500000000000000000000000000000000000000000000000000000000000000640000000000000000000000000000000000000000000000000000000000015f90";

describe("Aave test reserve on Base Sepolia", () => {
  it("allowing Aave USDC also allows aUSDC in one call, byte for byte the example's owner call", () => {
    const plan = buildAllowTokenCall(baseSepoliaConfig, AAVE_SEPOLIA_USDC)!;
    expect(plan.data).toBe(OWNER_CALLS_STEP_1);
    expect(decodeAllowTokenCall(plan.data, plan.setting, plan.companions.map((c) => c.setting))?.matchesReview).toBe(true);
    // A single-token review never matches the two-token call.
    expect(decodeAllowTokenCall(plan.data, plan.setting)).toBeUndefined();
  });

  it("adds aUSDC only when it is not allowed yet", () => {
    const plan = buildAllowTokenCall(baseSepoliaConfig, AAVE_SEPOLIA_USDC, (token) => token === AAVE_SEPOLIA_AUSDC)!;
    const decoded = decodeFunctionData({ abi: frogVaultAbi, data: plan.data });
    expect((decoded.args![0] as readonly { token: Address }[]).map((s) => s.token)).toEqual([AAVE_SEPOLIA_USDC]);
  });

  it("never offers the owner-only tokens to Frog Farm's Farmhands, faucet funding or Break-it", () => {
    const registry = getHireRegistry(baseSepoliaConfig);
    const offered = [registry.settlement, ...registry.assets].flatMap((t) => (t ? [t.address.toLowerCase()] : []));
    expect(offered.some((a) => AAVE.includes(a))).toBe(false);
    expect(testnetTrackedTokens(baseSepoliaConfig).some((t) => AAVE.includes(t.address.toLowerCase()))).toBe(false);
    const [tusdc, twbtc] = baseSepoliaConfig.tokens;
    const grant = { tokenIn: twbtc!.address, tokenOut: tusdc!.address, adapter: baseSepoliaConfig.adapters[0]!.address } as GrantView;
    const route = disallowedRoute(baseSepoliaConfig, grant, undefined).toLowerCase() as Hex;
    expect(AAVE.some((a) => route.includes(a.slice(2)))).toBe(false);
  });
});

describe("adapter labels", () => {
  it("resolves configured and guarded deployments before the neutral unlisted label", () => {
    const guarded = baseSepoliaConfig.guardedAdapters[0]!.address;
    const configured = baseSepoliaConfig.adapters[0]!.address;
    expect(adapterLabel(baseSepoliaConfig, configured)).not.toBe(UNLISTED_ADAPTER_LABEL);
    expect(adapterLabel(baseSepoliaConfig, guarded.toLowerCase())).not.toBe(UNLISTED_ADAPTER_LABEL);
    // The guarded adapter keeps its label even on a config that lists it only as guarded.
    const guardedOnly = { ...baseSepoliaConfig, adapters: baseSepoliaConfig.adapters.filter((a) => a.address !== guarded) };
    expect(adapterLabel(guardedOnly, guarded)).not.toBe(UNLISTED_ADAPTER_LABEL);
    expect(adapterLabel(baseSepoliaConfig, getAddress("0x53f83578d4cb189659d8ec6192879cc6a6f47736"))).toBe(UNLISTED_ADAPTER_LABEL);
  });
});
