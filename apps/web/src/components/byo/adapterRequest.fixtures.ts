import { keccak256, zeroHash, type Address, type Hex } from "viem";
import { checkTradeTest, sourcifyLink, type AdapterCheck, type AdapterTier } from "@/lib/adapterChecks";
import type { AdapterReviewReady, AdapterRiskInputs, VerifiedAdapterProposal } from "@/lib/byo/adapterProposal";
import { encodeSetAdapter } from "@/lib/vaultCalls";
import type { AdapterInboxReview } from "./AdapterRequestCard";

/** Test and story fixtures for the adapter request card. Not used by the app. */

export const FIXTURE_VAULT = "0x4b1f6c2e9a0d3f5b7c8e1a2d4f6b8c0e2a4d6f81" as Address;
export const FIXTURE_ADAPTER = "0x7e2d9c4b1a0f3e5d8c6b4a2f0e9d7c5b3a1f8e62" as Address;
export const FIXTURE_OPERATOR = "0x5c3a1e9f7d5b3a1c9e7f5d3b1a9c7e5f3d1b9a72" as Address;
const CODE = "0x6080604052" as Hex;
const USDC = "0x036cbd53842c5426634e7929541ec2318f3dcf7e" as Address;
const WETH = "0x4200000000000000000000000000000000000006" as Address;

export function fixtureChecks(tier: AdapterTier, chainId = 84532): AdapterCheck[] {
  const pass = (id: AdapterCheck["id"], label: string, reason: string, extra: Partial<AdapterCheck> = {}): AdapterCheck =>
    ({ id, label, status: "pass", reason, ...extra });
  const checks: AdapterCheck[] = [
    pass("code", "Code matches", "The code at this address matches the codehash your agent sent."),
    pass("source", "Source is public", "Sourcify has the full source, matched to this code.", { link: sourcifyLink(chainId, FIXTURE_ADAPTER, "full") }),
    pass("proxy", "Not a proxy", "No proxy slots, no forwarding code, and no DELEGATECALL, CALLCODE or SELFDESTRUCT."),
    pass("owner-functions", "No owner controls", "No owner, upgrade, setter or pause functions in its function list or verified source.", { heuristic: true }),
    pass("swap-selector", "Has the swap function", "It has the exact ISwapAdapter swap function."),
    checkTradeTest(chainId),
  ];
  if (tier === "blocked") {
    checks[2] = { ...checks[2]!, status: "fail", reason: "Its code uses DELEGATECALL, first at byte 412." };
  }
  if (tier === "incomplete") {
    checks[1] = { id: "source", label: "Source is public", status: "not-run", reason: "Could not reach Sourcify. Try again in a moment." };
  }
  return checks;
}

export const FIXTURE_RISK: AdapterRiskInputs = {
  pairs: [{
    tokenIn: USDC, tokenOut: WETH,
    inSymbol: "USDC", outSymbol: "WETH", spreadBps: 100, priceCheck: "on",
  }],
  budgets: [{ token: USDC, symbol: "USDC", decimals: 6, remaining: 500_000_000n }],
  grantCount: 1,
};

export interface FixtureOptions {
  tier?: AdapterTier;
  chainId?: number;
  risk?: AdapterRiskInputs;
  alreadyEnabled?: boolean;
  mainnetSuppressed?: boolean;
  mode?: AdapterInboxReview["mode"];
  withTransaction?: boolean;
  purpose?: string;
}

export function adapterFixtureReview(options: FixtureOptions = {}): AdapterInboxReview {
  const tier = options.tier ?? "checks-passed";
  const chainId = options.chainId ?? 84532;
  const codehash = keccak256(CODE);
  const payload = {
    kind: "adapter.enable" as const, chainId, vault: FIXTURE_VAULT, adapter: FIXTURE_ADAPTER, codehash,
    sourceUrl: `https://repo.sourcify.dev/${chainId}/${FIXTURE_ADAPTER}`, routeEncoding: "uniswap-v3-path" as const,
    pairs: options.risk?.pairs.map(({ tokenIn, tokenOut }) => ({ tokenIn, tokenOut })) ?? FIXTURE_RISK.pairs.map(({ tokenIn, tokenOut }) => ({ tokenIn, tokenOut })),
    purpose: options.purpose ?? "trade USDC for WETH through a 0.05% Uniswap pool",
  };
  const verified = {
    chainId,
    proposal: {
      vault: FIXTURE_VAULT, operator: FIXTURE_OPERATOR, proposer: FIXTURE_OPERATOR, nonce: 3n,
      issuedAt: 1_796_400_000n, expiresAt: 1_796_486_400n, playbookHash: zeroHash, basedOnBlock: 41_200_000n,
      kind: "adapter.enable" as const, payloadHash: zeroHash, stateHash: zeroHash,
    },
    payload,
    payloadBytes: new Uint8Array(),
    digest: keccak256(new TextEncoder().encode(`fixture:${tier}:${chainId}`)),
    authorization: undefined,
    authorizationDigest: undefined,
  } as unknown as VerifiedAdapterProposal;
  const mainnetSuppressed = options.mainnetSuppressed ?? false;
  const offers = (tier === "reviewed" || tier === "checks-passed") && !mainnetSuppressed && !options.alreadyEnabled;
  const result: AdapterReviewReady = {
    status: "review",
    verified,
    report: {
      adapter: FIXTURE_ADAPTER, chainId, liveCodehash: codehash, checks: fixtureChecks(tier, chainId), tier, inManifest: tier === "reviewed",
    },
    alreadyEnabled: options.alreadyEnabled ?? false,
    stateChanged: options.alreadyEnabled ?? false,
    blockNumber: 41_200_120n,
    risk: options.risk ?? FIXTURE_RISK,
    mainnetSuppressed,
    transaction: offers && (options.withTransaction ?? true)
      ? { chainId, account: "0x9f8e7d6c5b4a39281706f5e4d3c2b1a098765432", to: FIXTURE_VAULT, data: encodeSetAdapter(FIXTURE_ADAPTER, true), value: 0n }
      : undefined,
  };
  return { kind: "adapter", result, mode: options.mode ?? "ready", estimatedFeeLabel: "0.000004 ETH" };
}
