import { encodeAbiParameters, encodeEventTopics, type Address, type Hex } from "viem";
import { describe, expect, it } from "vitest";
import { frogVaultAbi, frogVaultFactoryAbi } from "@/abi";
import type { GrantView, VaultState } from "./chainReads";
import {
  deriveJourney,
  extractConfirmedGrants,
  extractConfirmedVault,
  hasVaultBalance,
  nextStepAfter,
  txFlowPhase,
} from "./journey";

const OWNER = "0x53aa6424FBDc2AB89A00A39fbdBeDaCb6dcb92c9" as Address;
const FACTORY = "0x6b7800000000000000000000000000000000272F" as Address;
const VAULT = "0xc9Ba16C1BE988E2D541948dcc09f68B096872E25" as Address;
const OPERATOR = "0x895900000000000000000000000000000000d05b" as Address;
const TOKEN_A = "0x00000000000000000000000000000000000000a1" as Address;
const TOKEN_B = "0x00000000000000000000000000000000000000b2" as Address;
const ADAPTER = "0x00000000000000000000000000000000000000c3" as Address;
const ROUTE_HASH = `0x${"11".repeat(32)}` as Hex;
const TX_HASH = `0x${"ab".repeat(32)}` as Hex;

function sampleGrant(overrides: Partial<GrantView> = {}): GrantView {
  return {
    id: 1n,
    operator: OPERATOR,
    adapter: ADAPTER,
    tokenIn: TOKEN_A,
    tokenOut: TOKEN_B,
    maxAmountPerTrade: 100_000_000n,
    totalBudget: 500_000_000n,
    spent: 0n,
    expiry: 2_000_000_000n,
    revoked: false,
    windowSeconds: 21_600,
    maxExecutionsPerWindow: 4,
    remaining: 4n,
    windowStart: 0n,
    windowResetsAt: 0n,
    executionsInWindow: 0,
    ...overrides,
  };
}

function sampleVault(overrides: Partial<VaultState> = {}): VaultState {
  return {
    address: VAULT,
    owner: OWNER,
    nextGrantId: 1n,
    omittedGrants: 0n,
    nowSeconds: 1_900_000_000n,
    nativeBalance: 0n,
    tokens: [
      {
        address: TOKEN_A,
        symbol: "tUSDC",
        decimals: 6,
        balance: 0n,
        config: { allowed: true, feed: TOKEN_A, maxStaleness: 3600, maxSpreadBps: 200, oracleCheckDisabled: false },
      },
    ],
    adapters: [],
    grants: [],
    ...overrides,
  };
}

describe("deriveJourney", () => {
  it("highlights Connect wallet when disconnected", () => {
    const j = deriveJourney({ deployed: true, connected: false, vaults: [], states: [] });
    expect(j.complete).toBe(false);
    expect(j.currentStep?.id).toBe("connect");
    expect(j.steps.map((s) => s.status)).toEqual(["current", "upcoming", "upcoming", "upcoming"]);
    expect(j.steps[0].action).toEqual({ kind: "connect" });
    expect(j.steps[2].action).toEqual({ kind: "connect" });
  });

  it("highlights Create vault when connected with zero vaults", () => {
    const j = deriveJourney({ deployed: true, connected: true, vaults: [], states: [] });
    expect(j.complete).toBe(false);
    expect(j.currentStep?.id).toBe("create");
    expect(j.steps.map((s) => s.status)).toEqual(["done", "current", "upcoming", "upcoming"]);
    expect(j.steps[1].action).toEqual({ kind: "create" });
  });

  it("highlights Deposit funds when an empty vault exists and links straight to deposit", () => {
    const j = deriveJourney({
      deployed: true,
      connected: true,
      vaults: [VAULT],
      selectedVault: VAULT,
      states: [sampleVault()],
    });
    expect(j.complete).toBe(false);
    expect(j.hasVault).toBe(true);
    expect(j.hasBalance).toBe(false);
    expect(j.currentStep?.id).toBe("deposit");
    expect(j.steps[2].action).toEqual({ kind: "href", href: `/vault?vault=${VAULT}#deposit-funds` });
    expect(j.steps[3].action).toEqual({ kind: "href", href: `/permissions?vault=${VAULT}` });
  });

  it("highlights Hire a Farmhand when funded but only revoked grants exist", () => {
    const fundedRevoked = sampleVault({
      tokens: [{ ...sampleVault().tokens[0], balance: 10_000_000n }],
      grants: [sampleGrant({ revoked: true })],
    });
    const j = deriveJourney({
      deployed: true,
      connected: true,
      vaults: [VAULT],
      selectedVault: VAULT,
      states: [fundedRevoked],
    });
    expect(j.hasBalance).toBe(true);
    expect(j.hasActiveGrant).toBe(false);
    expect(j.complete).toBe(false);
    expect(j.currentStep?.id).toBe("hire");
    expect(j.steps.map((s) => s.status)).toEqual(["done", "done", "done", "current"]);
  });

  it("marks journey complete when vault exists, has funds, and has an active unrevoked grant", () => {
    const ready = sampleVault({
      tokens: [{ ...sampleVault().tokens[0], balance: 10_000_000n }],
      grants: [sampleGrant()],
    });
    const j = deriveJourney({
      deployed: true,
      connected: true,
      vaults: [VAULT],
      selectedVault: VAULT,
      states: [ready],
    });
    expect(j.complete).toBe(true);
    expect(j.currentStep).toBeUndefined();
    expect(j.steps.every((s) => s.status === "done")).toBe(true);
  });

  it("reflects ONLY the selected farm when the owner has both a funded farm and a brand-new empty farm", () => {
    const NEW_VAULT = "0x6Fb200000000000000000000000000000000045C" as Address;
    const oldReady = sampleVault({
      address: VAULT,
      tokens: [{ ...sampleVault().tokens[0], balance: 20_000_000n }],
      grants: [sampleGrant()],
    });
    const brandNew = sampleVault({
      address: NEW_VAULT,
      tokens: [{ ...sampleVault().tokens[0], balance: 0n }],
      grants: [],
    });
    const jNew = deriveJourney({
      deployed: true,
      connected: true,
      vaults: [VAULT, NEW_VAULT],
      selectedVault: NEW_VAULT,
      states: [oldReady, brandNew],
    });
    expect(jNew.complete).toBe(false);
    expect(jNew.hasBalance).toBe(false);
    expect(jNew.hasActiveGrant).toBe(false);
    expect(jNew.currentStep?.id).toBe("deposit");
    expect(jNew.steps[2].action).toEqual({ kind: "href", href: `/vault?vault=${NEW_VAULT}#deposit-funds` });

    const jOld = deriveJourney({
      deployed: true,
      connected: true,
      vaults: [VAULT, NEW_VAULT],
      selectedVault: VAULT,
      states: [oldReady, brandNew],
    });
    expect(jOld.complete).toBe(true);
    expect(jOld.hasBalance).toBe(true);
    expect(jOld.hasActiveGrant).toBe(true);
  });

  it("treats native balance as funded", () => {
    expect(hasVaultBalance(sampleVault({ nativeBalance: 1_000_000_000_000_000n }))).toBe(true);
    expect(hasVaultBalance(sampleVault({ nativeBalance: 0n }))).toBe(false);
  });
});

describe("txFlowPhase", () => {
  it("separates editing, in-flight, confirmed, unconfirmed, and reverted states", () => {
    expect(txFlowPhase({ status: "idle" })).toBe("editing");
    expect(txFlowPhase({ status: "signing" })).toBe("in-flight");
    expect(txFlowPhase({ status: "pending", hash: TX_HASH })).toBe("in-flight");
    expect(txFlowPhase({ status: "confirmed", hash: TX_HASH })).toBe("confirmed");
    expect(txFlowPhase({ status: "unconfirmed", hash: TX_HASH, error: "RPC timeout" })).toBe("unconfirmed");
    expect(txFlowPhase({ status: "failed", error: "User rejected" })).toBe("editing");
    expect(txFlowPhase({ status: "failed", hash: TX_HASH, error: "Transaction reverted." })).toBe("reverted");
  });
});

describe("nextStepAfter", () => {
  it("guides each completed action directly to the next quest step", () => {
    expect(nextStepAfter("create-vault", VAULT).primary).toEqual({
      label: "Deposit",
      href: `/vault?vault=${VAULT}#deposit-funds`,
    });
    // After a deposit with no agent, both kinds of agent are offered.
    expect(nextStepAfter("deposit", VAULT)).toEqual({
      primary: { label: "Hire a Farmhand", href: `/permissions?vault=${VAULT}` },
      secondary: { label: "Bring your own agent", href: `/agents/pair?vault=${VAULT}` },
    });
    expect(nextStepAfter("deposit", VAULT, { canPair: false }).secondary).toEqual({
      label: "See your vaults",
      href: `/?vault=${VAULT}`,
    });
    expect(nextStepAfter("deposit", VAULT, { hasActiveFarmhand: true })).toEqual({
      primary: { label: "See your vaults", href: `/?vault=${VAULT}` },
      secondary: { label: "View activity", href: `/activity?vault=${VAULT}` },
    });
    expect(nextStepAfter("hire", VAULT)).toEqual({
      primary: { label: "See your vaults", href: `/?vault=${VAULT}` },
      secondary: { label: "View activity", href: `/activity?vault=${VAULT}` },
    });
    expect(nextStepAfter("withdraw", VAULT).primary.href).toBe(`/vault?vault=${VAULT}`);
    expect(nextStepAfter("revoke", VAULT).primary.href).toBe(`/vault?vault=${VAULT}`);
    expect(nextStepAfter("change-limits", VAULT).primary.href).toBe(`/vault?vault=${VAULT}&tab=permissions`);
  });
});

describe("receipt log extractors", () => {
  it("extracts VaultCreated matching factory and owner", () => {
    const topics = encodeEventTopics({
      abi: frogVaultFactoryAbi,
      eventName: "VaultCreated",
      args: { vault: VAULT, owner: OWNER },
    });
    const found = extractConfirmedVault(
      { logs: [{ address: FACTORY, topics, data: "0x" } as never] },
      FACTORY,
      OWNER,
    );
    expect(found?.toLowerCase()).toBe(VAULT.toLowerCase());
  });

  it("extracts GrantCreated events matching the vault", () => {
    const topics = encodeEventTopics({
      abi: frogVaultAbi,
      eventName: "GrantCreated",
      args: { grantId: 2n, operator: OPERATOR, adapter: ADAPTER },
    });
    const data = encodeAbiParameters(
      [
        { type: "address" },
        { type: "address" },
        { type: "uint256" },
        { type: "uint256" },
        { type: "uint64" },
        { type: "bytes32[]" },
      ],
      [TOKEN_A, TOKEN_B, 100_000_000n, 500_000_000n, 2_000_000_000n, [ROUTE_HASH]],
    );
    const rateTopics = encodeEventTopics({
      abi: frogVaultAbi,
      eventName: "GrantRateLimitSet",
      args: { grantId: 2n },
    });
    const rateData = encodeAbiParameters(
      [{ type: "uint32" }, { type: "uint32" }],
      [4, 21_600],
    );
    const grants = extractConfirmedGrants(
      {
        logs: [
          { address: VAULT, topics, data } as never,
          { address: VAULT, topics: rateTopics, data: rateData } as never,
        ],
      },
      VAULT,
    );
    expect(grants).toHaveLength(1);
    expect(grants[0].grantId).toBe(2n);
    expect(grants[0].maxAmountPerTrade).toBe(100_000_000n);
    expect(grants[0].totalBudget).toBe(500_000_000n);
    expect(grants[0].windowSeconds).toBe(21_600);
    expect(grants[0].maxExecutionsPerWindow).toBe(4);
  });
});
